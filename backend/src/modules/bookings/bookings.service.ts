import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { TboClient } from '../../integrations/tbo/tbo.client';
import {
  canExecuteTicketing,
  getTboConfig,
  isStagingDemoTicketing,
} from '../../integrations/tbo/tbo.config';
import {
  getAppEnvironmentConfig,
  validatePreConnectionIsolation,
  verifyDatabaseEnvironmentMarker,
} from '../../config/app-environment';
import { BusinessWalletService } from '../business-wallet/business-wallet.service';
import { PaymentsService } from '../payments/payments.service';
import { PricingService } from '../pricing/pricing.service';
import { ParsedTboSsrCatalog, parseTboSsrResponse } from '../flights/flights.service';
import { EticketPdfService } from './eticket-pdf.service';
import type { PendingBookingReconciliationService } from '../../jobs/pending-booking-reconciliation.service';
import { encryptDocumentNumber, decryptDocumentNumber } from '../../common/crypto/document-encryption';
import {
  ValidatePassengersInput,
  CreateBookingDraftInput,
  ConfirmBookingInput,
  validatePassengerAgeForTravelDate,
  SSRSelectionInput,
} from '../../common/validation';
import { BookingStatus, PassengerType, SSRType } from '../../common/types';

function roundMoney(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tboClient: TboClient,
    private readonly walletService: BusinessWalletService,
    private readonly paymentsService: PaymentsService,
    private readonly pricingService: PricingService,
    private readonly eticketPdfService: EticketPdfService,
    @Optional()
    @Inject('BOOKING_RECONCILIATION_SERVICE')
    private readonly reconciliationService?: Pick<
      PendingBookingReconciliationService,
      'enqueueBookingReconciliation'
    >,
  ) {}

  private async assertStagingIsolationIfRequired(): Promise<void> {
    const envConfig = getAppEnvironmentConfig();
    if (!envConfig.isStaging) {
      return;
    }
    if (typeof (this.prisma as any)?.ensureDatabaseIsolation === 'function') {
      await (this.prisma as any).ensureDatabaseIsolation();
      return;
    }
    validatePreConnectionIsolation(envConfig);
    await verifyDatabaseEnvironmentMarker(this.prisma as any, 'STAGING');
  }

  /**
   * Resolve and validate persisted FlightOffer / FlightSearch / FareQuote for (traceId, resultIndex, optional returnResultIndex).
   * Rejects expired offers, cross-tenant offers, mismatched passenger counts, or mismatched ResultIndex values.
   */
  private async resolveValidatedOffers(
    traceId: string,
    resultIndex: string,
    returnResultIndex?: string | null,
    businessAccountId?: string | null,
    isSuperAdmin = false,
  ): Promise<{
    flightSearch: any | null;
    flightOffer: any | null;
    returnFlightOffer: any | null;
    fareQuote: any | null;
    returnFareQuote: any | null;
    offerExpiresAt: Date | null;
  }> {
    const hasSearchModel = Boolean((this.prisma as any).flightSearch?.findUnique);
    const hasFareQuoteModel = Boolean((this.prisma as any).fareQuote?.findFirst);

    const requestedIndexes = returnResultIndex ? [resultIndex, returnResultIndex] : [resultIndex];

    const flightSearch = hasSearchModel
      ? await this.prisma.flightSearch.findUnique({
          where: { traceId },
          include: {
            offers: {
              where: { resultIndex: { in: requestedIndexes } },
            },
          },
        })
      : null;

    if (flightSearch) {
      if (flightSearch.expiresAt && flightSearch.expiresAt < new Date()) {
        throw new BadRequestException(
          'The selected flight offer has expired. Please run a fresh flight search.',
        );
      }

      if (
        !isSuperAdmin &&
        flightSearch.businessAccountId &&
        businessAccountId &&
        flightSearch.businessAccountId !== businessAccountId
      ) {
        throw new ForbiddenException(
          'The selected flight offer does not belong to your authorized business account.',
        );
      }

      const offersByIndex = new Map<string, any>();
      for (const offer of flightSearch.offers || []) {
        offersByIndex.set(offer.resultIndex, offer);
      }

      if (!offersByIndex.has(resultIndex)) {
        throw new BadRequestException(
          'Invalid flight selection: Outbound ResultIndex does not belong to the active TraceId search session.',
        );
      }
      if (returnResultIndex && !offersByIndex.has(returnResultIndex)) {
        throw new BadRequestException(
          'Invalid flight selection: Return ResultIndex does not belong to the active TraceId search session.',
        );
      }
    }

    const loadQuote = async (idx?: string | null) => {
      if (!idx || !hasFareQuoteModel) return null;
      const fq = await this.prisma.fareQuote.findFirst({
        where: { traceId, resultIndex: idx },
        orderBy: { createdAt: 'desc' },
      });
      if (fq) {
        if (fq.expiresAt && fq.expiresAt < new Date()) {
          throw new BadRequestException(
            'The verified FareQuote has expired. Please re-verify the flight fare before booking.',
          );
        }
        if (
          !isSuperAdmin &&
          fq.businessAccountId &&
          businessAccountId &&
          fq.businessAccountId !== businessAccountId
        ) {
          throw new ForbiddenException(
            'The verified FareQuote does not belong to your authorized business account.',
          );
        }
      }
      return fq;
    };

    const [fareQuote, returnFareQuote] = await Promise.all([
      loadQuote(resultIndex),
      loadQuote(returnResultIndex),
    ]);

    const offersByIndex = new Map<string, any>();
    for (const offer of flightSearch?.offers || []) {
      offersByIndex.set(offer.resultIndex, offer);
    }

    const flightOffer = offersByIndex.get(resultIndex) || null;
    const returnFlightOffer = returnResultIndex
      ? offersByIndex.get(returnResultIndex) || null
      : null;

    const offerExpiresAt =
      fareQuote?.expiresAt ||
      returnFareQuote?.expiresAt ||
      flightSearch?.expiresAt ||
      new Date(Date.now() + 25 * 60 * 1000);

    return {
      flightSearch,
      flightOffer,
      returnFlightOffer,
      fareQuote,
      returnFareQuote,
      offerExpiresAt,
    };
  }

  private assertPassengerCountsMatchSearch(flightSearch: any, passengers: any[]) {
    if (!flightSearch) return;
    if (
      flightSearch.adults === undefined &&
      flightSearch.children === undefined &&
      flightSearch.infants === undefined
    ) {
      return;
    }
    const adults = passengers.filter((p) => p.type === PassengerType.ADULT).length;
    const children = passengers.filter((p) => p.type === PassengerType.CHILD).length;
    const infants = passengers.filter((p) => p.type === PassengerType.INFANT).length;

    if (
      (flightSearch.adults !== undefined && adults !== Number(flightSearch.adults)) ||
      (flightSearch.children !== undefined && children !== Number(flightSearch.children)) ||
      (flightSearch.infants !== undefined && infants !== Number(flightSearch.infants))
    ) {
      throw new BadRequestException(
        `Passenger counts (${adults}A, ${children}C, ${infants}I) do not match the searched itinerary (${flightSearch.adults ?? 0}A, ${flightSearch.children ?? 0}C, ${flightSearch.infants ?? 0}I).`,
      );
    }
  }

  /**
   * Validate passenger records against TBO and airline rules and re-verify the live fare
   */
  async validatePassengers(dto: ValidatePassengersInput, requestingUser?: any) {
    this.logger.log(
      `Validating ${dto.passengers.length} passengers for TraceId: ${dto.traceId}, ResultIndex: ${dto.resultIndex}${dto.returnResultIndex ? `, ReturnResultIndex: ${dto.returnResultIndex}` : ''}`,
    );

    const adults = dto.passengers.filter((p) => p.type === PassengerType.ADULT);
    const children = dto.passengers.filter((p) => p.type === PassengerType.CHILD);
    const infants = dto.passengers.filter((p) => p.type === PassengerType.INFANT);

    if (adults.length < 1) {
      throw new BadRequestException('At least one adult passenger is required.');
    }

    if (infants.length > adults.length) {
      throw new BadRequestException('Infant count cannot exceed adult count.');
    }

    // Verify infant associations
    for (let i = 0; i < infants.length; i++) {
      const infant = infants[i];
      if (
        infant.associatedAdultIndex === undefined ||
        infant.associatedAdultIndex < 0 ||
        infant.associatedAdultIndex >= dto.passengers.length ||
        dto.passengers[infant.associatedAdultIndex]?.type !== PassengerType.ADULT
      ) {
        throw new BadRequestException(
          `Infant ${infant.firstName} ${infant.lastName} must be linked to a valid adult passenger.`,
        );
      }
    }

    // Verify offer ownership, passenger counts, and expiry if persisted
    const { flightSearch, flightOffer, returnFlightOffer, fareQuote, returnFareQuote } =
      await this.resolveValidatedOffers(
        dto.traceId,
        dto.resultIndex,
        dto.returnResultIndex,
        requestingUser?.businessAccountId || null,
        requestingUser?.role === 'SUPER_ADMIN',
      );
    this.assertPassengerCountsMatchSearch(flightSearch, dto.passengers);

    // P3: Validate passenger DOB against actual outbound (and return) travel dates
    const outboundTravelDate =
      dto.departureDate ||
      (flightSearch?.departureDate
        ? new Date(flightSearch.departureDate).toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 10));
    const returnTravelDate =
      dto.returnDate ||
      (flightSearch?.returnDate
        ? new Date(flightSearch.returnDate).toISOString().slice(0, 10)
        : null);
    this.assertPassengerAgesForTravelDates(dto.passengers, outboundTravelDate, returnTravelDate);

    // P1: Server-side SSR availability & price verification (never trust client-submitted SSR prices)
    const valObSegs =
      ((fareQuote?.rawQuote as any)?.segments as any[]) ||
      ((flightOffer?.rawPayload as any)?.segments as any[]) ||
      [];
    const valIbSegs =
      ((returnFareQuote?.rawQuote as any)?.segments as any[]) ||
      ((returnFlightOffer?.rawPayload as any)?.segments as any[]) ||
      [];
    await this.verifyAndResolveSsrSelections({
      traceId: dto.traceId,
      outboundResultIndex: dto.resultIndex,
      returnResultIndex: dto.returnResultIndex || null,
      passengers: dto.passengers,
      ssrSelections: dto.ssrSelections || [],
      outboundCatalog: (fareQuote?.rawQuote as any)?._ssrCatalog || null,
      returnCatalog: (returnFareQuote?.rawQuote as any)?._ssrCatalog || null,
      outboundSegments: valObSegs,
      returnSegments: valIbSegs,
    });

    const quoteLeg = async (
      idx: string,
      legLabel: string,
    ): Promise<{
      confirmedResultIndex: string;
      isPriceChanged: boolean;
      sellingPrice: number | undefined;
    }> => {
      const devMockAllowed =
        process.env.NODE_ENV === 'development' && process.env.TBO_DEV_MOCK_FALLBACK === 'true';
      if (dto.traceId.startsWith('dev-mock-') && devMockAllowed) {
        return { confirmedResultIndex: idx, isPriceChanged: false, sellingPrice: undefined };
      }
      let quoteResponse: any;
      try {
        quoteResponse = await this.tboClient.fareQuote(dto.traceId, idx, 'redacted-logs');
      } catch (err: any) {
        this.logger.warn(`Provider ${legLabel} fare revalidation notice: ${err.message}`);
        return { confirmedResultIndex: idx, isPriceChanged: false, sellingPrice: undefined };
      }
      const providerStatus = quoteResponse?.Response?.ResponseStatus;
      if (quoteResponse?.Response && providerStatus !== undefined && providerStatus !== 1) {
        const errMsg =
          quoteResponse?.Response?.Error?.ErrorMessage ||
          `Selected ${legLabel.toLowerCase()} flight offer is no longer available or has expired.`;
        throw new BadRequestException(`${legLabel}: ${errMsg}`);
      }
      const res = quoteResponse?.Response?.Results;
      const isPriceChanged = Boolean(quoteResponse?.Response?.IsPriceChanged);
      const confirmedResultIndex = res?.ResultIndex || idx;
      let sellingPrice: number | undefined;
      if (res?.Fare) {
        const baseFare = Number(res.Fare.BaseFare || 0);
        const taxes = Number(res.Fare.Tax || 0) + Number(res.Fare.OtherCharges || 0);
        const segList = Array.isArray(res.Segments?.[0]) ? res.Segments[0] : res.Segments || [];
        const firstSeg = segList[0];
        const lastSeg = segList[segList.length - 1] || firstSeg;
        const waiveMarkup =
          requestingUser?.role === 'SUPER_ADMIN' && !requestingUser?.businessAccountId;
        const pricing = await this.pricingService.calculatePrice({
          businessAccountId: requestingUser?.businessAccountId || null,
          airlineCode: firstSeg?.Airline?.AirlineCode,
          origin: firstSeg?.Origin?.Airport?.AirportCode,
          destination: lastSeg?.Destination?.Airport?.AirportCode,
          providerBaseFare: baseFare,
          providerTaxes: taxes,
          waiveMarkup,
        });
        sellingPrice = pricing.sellingPrice;
      }
      return { confirmedResultIndex, isPriceChanged, sellingPrice };
    };

    const obCheck = await quoteLeg(dto.resultIndex, 'Outbound');
    const ibCheck = dto.returnResultIndex
      ? await quoteLeg(dto.returnResultIndex, 'Return')
      : null;

    const verifiedSellingPrice =
      obCheck.sellingPrice !== undefined || ibCheck?.sellingPrice !== undefined
        ? roundMoney((obCheck.sellingPrice || 0) + (ibCheck?.sellingPrice || 0))
        : undefined;

    return {
      valid: true,
      traceId: dto.traceId,
      resultIndex: obCheck.confirmedResultIndex,
      ...(ibCheck ? { returnResultIndex: ibCheck.confirmedResultIndex } : {}),
      passengerCounts: {
        adults: adults.length,
        children: children.length,
        infants: infants.length,
        total: dto.passengers.length,
      },
      contact: dto.contact,
      isPriceChanged: Boolean(obCheck.isPriceChanged || ibCheck?.isPriceChanged),
      verifiedFare: verifiedSellingPrice,
    };
  }

  /**
   * Create a persistent booking draft in PostgreSQL database.
   * Authoritatively resolves persisted FlightOffer / FareQuote so frontend cannot spoof ResultIndex or fares.
   */
  async createDraftBooking(
    dto: CreateBookingDraftInput,
    customerUserId?: string,
    businessAccountId?: string,
    requestingUser?: any,
    pricingContext?: string,
  ) {
    this.logger.log(
      `Creating booking draft for TraceId=${dto.traceId}, ResultIndex=${dto.resultIndex}`,
    );

    await this.assertStagingIsolationIfRequired();

    if (!dto.traceId?.trim() || !dto.resultIndex?.trim()) {
      throw new BadRequestException('Valid flight TraceId and ResultIndex are required.');
    }

    // Resolve customer
    let customer = customerUserId
      ? await this.prisma.customer.findFirst({
          where: { userId: customerUserId },
          include: { memberships: true },
        })
      : null;

    if (!customer) {
      customer = await this.prisma.customer.findFirst({
        include: { memberships: true },
      });
      if (!customer) {
        throw new BadRequestException('No customer account found for booking reservation.');
      }
    }

    const isSuperAdmin = requestingUser?.role === 'SUPER_ADMIN';
    const bAccountId = isSuperAdmin
      ? businessAccountId || null
      : requestingUser?.businessAccountId ||
        businessAccountId ||
        customer.memberships?.[0]?.businessAccountId ||
        null;

    // Validate & resolve persisted FlightOffer / FareQuote for outbound (and return if split RT)
    const {
      flightSearch,
      flightOffer,
      returnFlightOffer,
      fareQuote,
      returnFareQuote,
      offerExpiresAt,
    } = await this.resolveValidatedOffers(
      dto.traceId,
      dto.resultIndex,
      dto.returnResultIndex,
      bAccountId,
      isSuperAdmin,
    );
    this.assertPassengerCountsMatchSearch(flightSearch, dto.passengers);

    // When ticketing is enabled, require verified persisted offers/quotes
    if (
      canExecuteTicketing(getTboConfig()) &&
      ((!flightOffer && !fareQuote) ||
        (dto.returnResultIndex && !returnFlightOffer && !returnFareQuote)) &&
      !dto.traceId.startsWith('dev-mock-')
    ) {
      throw new BadRequestException(
        'Selected flight offer could not be verified against an active search session. Please search again.',
      );
    }

    const rawQuote = (fareQuote?.rawQuote as any) || null;
    const rawOffer = (flightOffer?.rawPayload as any) || null;
    const rawReturnQuote = (returnFareQuote?.rawQuote as any) || null;
    const rawReturnOffer = (returnFlightOffer?.rawPayload as any) || null;

    // Authoritative flight metadata: prefer FareQuote -> FlightOffer -> validated DTO fallback
    const resolvedResultIndex =
      rawQuote?.resultIndex || flightOffer?.resultIndex || dto.resultIndex;
    const resolvedReturnResultIndex = dto.returnResultIndex
      ? rawReturnQuote?.resultIndex || returnFlightOffer?.resultIndex || dto.returnResultIndex
      : null;

    const dtoSegments = Array.isArray((dto.flightDetails as any)?.segments)
      ? ((dto.flightDetails as any).segments as any[])
      : [];

    const outboundSegments = (
      Array.isArray(rawQuote?.segments) && rawQuote.segments.length > 0
        ? rawQuote.segments
        : Array.isArray(rawOffer?.segments) && rawOffer.segments.length > 0
          ? rawOffer.segments
          : dtoSegments.filter((s: any) => Number(s?.tripIndicator || 1) === 1)
    ).map((s: any) => ({ ...s, tripIndicator: Number(s?.tripIndicator) === 2 ? 2 : 1 }));

    const returnSegments = resolvedReturnResultIndex
      ? (Array.isArray(rawReturnQuote?.segments) && rawReturnQuote.segments.length > 0
          ? rawReturnQuote.segments
          : Array.isArray(rawReturnOffer?.segments) && rawReturnOffer.segments.length > 0
            ? rawReturnOffer.segments
            : dtoSegments.filter((s: any) => Number(s?.tripIndicator) === 2)
        ).map((s: any) => ({ ...s, tripIndicator: 2 }))
      : [];

    const authoritativeSegments = [...outboundSegments, ...returnSegments];
    const outboundLegSegs = authoritativeSegments.filter((s: any) => s.tripIndicator === 1);
    const returnLegSegs = authoritativeSegments.filter((s: any) => s.tripIndicator === 2);

    const firstSeg = outboundLegSegs[0] || authoritativeSegments[0];
    const lastOutboundSeg = outboundLegSegs[outboundLegSegs.length - 1] || firstSeg;

    const airlineCode =
      firstSeg?.airlineCode ||
      flightOffer?.validatingAirline ||
      rawOffer?.airlineCode ||
      dto.flightDetails?.airlineCode ||
      'SG';
    const airlineName =
      firstSeg?.airlineName ||
      rawOffer?.airlineName ||
      dto.flightDetails?.airlineName ||
      airlineCode;
    const flightNumber =
      firstSeg?.flightNumber ||
      rawOffer?.flightNumber ||
      dto.flightDetails?.flightNumber ||
      `${airlineCode}-101`;
    const isLcc =
      rawQuote?.isLcc !== undefined
        ? Boolean(rawQuote.isLcc)
        : flightOffer
          ? Boolean(flightOffer.isLcc)
          : (dto.flightDetails?.isLcc ?? true);
    const returnIsLcc = resolvedReturnResultIndex
      ? rawReturnQuote?.isLcc !== undefined
        ? Boolean(rawReturnQuote.isLcc)
        : returnFlightOffer
          ? Boolean(returnFlightOffer.isLcc)
          : (dto.flightDetails?.returnIsLcc ?? isLcc)
      : null;

    const origin = (
      firstSeg?.originAirport ||
      rawOffer?.origin ||
      dto.flightDetails?.origin ||
      'DEL'
    )
      .slice(0, 3)
      .toUpperCase();
    const destination = (
      lastOutboundSeg?.destinationAirport ||
      rawOffer?.destination ||
      dto.flightDetails?.destination ||
      'BOM'
    )
      .slice(0, 3)
      .toUpperCase();
    const departureDateStr =
      rawOffer?.departureDate ||
      dto.flightDetails?.departureDate ||
      (firstSeg?.departureTime ? String(firstSeg.departureTime).slice(0, 10) : new Date().toISOString().slice(0, 10));
    const returnDateStr =
      rawOffer?.returnDate ||
      rawReturnOffer?.returnDate ||
      dto.flightDetails?.returnDate ||
      (returnLegSegs[0]?.departureTime ? String(returnLegSegs[0].departureTime).slice(0, 10) : null);
    const currency = (
      rawQuote?.currency ||
      flightOffer?.currency ||
      dto.flightDetails?.currency ||
      'INR'
    ).toUpperCase();

    // Authoritative provider base fare & taxes from server-side quote/offer (never trusting frontend selling price!)
    const obProviderBaseFare =
      rawQuote?.providerBaseFare !== undefined
        ? Number(rawQuote.providerBaseFare)
        : flightOffer
          ? Number(flightOffer.baseFare)
          : Number(dto.flightDetails?.baseFare ?? 0);
    const obProviderTaxes =
      rawQuote?.taxes !== undefined
        ? Number(rawQuote.taxes)
        : flightOffer
          ? Number(flightOffer.taxes)
          : Number(dto.flightDetails?.taxes ?? 0);

    const ibProviderBaseFare = resolvedReturnResultIndex
      ? rawReturnQuote?.providerBaseFare !== undefined
        ? Number(rawReturnQuote.providerBaseFare)
        : returnFlightOffer
          ? Number(returnFlightOffer.baseFare)
          : 0
      : 0;
    const ibProviderTaxes = resolvedReturnResultIndex
      ? rawReturnQuote?.taxes !== undefined
        ? Number(rawReturnQuote.taxes)
        : returnFlightOffer
          ? Number(returnFlightOffer.taxes)
          : 0
      : 0;

    const providerBaseFare = roundMoney(obProviderBaseFare + ibProviderBaseFare);
    const providerTaxes = roundMoney(obProviderTaxes + ibProviderTaxes);

    if (providerBaseFare <= 0 && providerTaxes <= 0) {
      throw new BadRequestException('Unable to determine valid provider fare for this selection.');
    }

    const departureDateTime = new Date(`${departureDateStr}T00:00:00Z`);
    const returnDateTime = returnDateStr ? new Date(`${returnDateStr}T00:00:00Z`) : null;

    // P3: Validate passenger ages against actual outbound and return travel dates
    this.assertPassengerAgesForTravelDates(dto.passengers, departureDateStr, returnDateStr);

    // P1: Server-side SSR availability & price verification (never trust client-submitted SSR prices)
    const validatedSsrs = await this.verifyAndResolveSsrSelections({
      traceId: dto.traceId,
      outboundResultIndex: resolvedResultIndex,
      returnResultIndex: resolvedReturnResultIndex,
      passengers: dto.passengers,
      ssrSelections: dto.ssrSelections || [],
      outboundCatalog: rawQuote?._ssrCatalog || null,
      returnCatalog: rawReturnQuote?._ssrCatalog || null,
      outboundSegments: outboundLegSegs,
      returnSegments: returnLegSegs,
    });
    const totalSsrAmount = roundMoney(
      validatedSsrs.reduce((sum, s) => sum + Number(s.price || 0), 0),
    );

    // Authoritative backend pricing calculation (single markup pass; 0% markup for Super Admin direct bookings)
    const normalizedPricingContext = (pricingContext || '').trim().toUpperCase();
    const waiveMarkup =
      requestingUser?.role === 'SUPER_ADMIN' &&
      !bAccountId &&
      normalizedPricingContext !== 'CUSTOMER';

    const obPricing = await this.pricingService.calculatePrice({
      businessAccountId: bAccountId,
      airlineCode,
      origin,
      destination,
      providerBaseFare: obProviderBaseFare,
      providerTaxes: obProviderTaxes,
      waiveMarkup,
    });

    const ibPricing =
      resolvedReturnResultIndex && (ibProviderBaseFare > 0 || ibProviderTaxes > 0)
        ? await this.pricingService.calculatePrice({
            businessAccountId: bAccountId,
            airlineCode:
              returnLegSegs[0]?.airlineCode ||
              returnFlightOffer?.validatingAirline ||
              dto.flightDetails?.returnAirlineCode ||
              airlineCode,
            origin: returnLegSegs[0]?.originAirport || destination,
            destination:
              returnLegSegs[returnLegSegs.length - 1]?.destinationAirport || origin,
            providerBaseFare: ibProviderBaseFare,
            providerTaxes: ibProviderTaxes,
            waiveMarkup,
          })
        : null;

    const bothFixedMarkup =
      obPricing.markupType === 'FIXED' && ibPricing?.markupType === 'FIXED';
    const totalMarkup = bothFixedMarkup
      ? roundMoney(Math.max(obPricing.markupAmount, ibPricing!.markupAmount))
      : roundMoney(obPricing.markupAmount + (ibPricing?.markupAmount || 0));
    const baseSellingPrice = bothFixedMarkup
      ? roundMoney(providerBaseFare + providerTaxes + totalMarkup)
      : roundMoney(obPricing.sellingPrice + (ibPricing?.sellingPrice || 0));
    const totalSellingPrice = roundMoney(baseSellingPrice + totalSsrAmount);

    const reference = `BK-${Date.now().toString(36).toUpperCase()}-${Math.floor(
      1000 + Math.random() * 9000,
    )}`;

    // Preserve structured passenger metadata (infant guardian index, lead flag, encrypted PAN), GST, & SSR details
    const bookingMeta = {
      passengerMeta: dto.passengers.map((p, idx) => ({
        index: idx,
        isLead: Boolean(p.isLead),
        associatedAdultIndex:
          p.type === PassengerType.INFANT ? (p.associatedAdultIndex ?? null) : null,
        panEncrypted:
          p.pan && p.pan.trim() ? encryptDocumentNumber(p.pan.trim().toUpperCase()) : null,
      })),
      gstDetails: dto.gstDetails?.gstNumber
        ? {
            gstNumber: dto.gstDetails.gstNumber.trim().toUpperCase(),
            companyName: dto.gstDetails.companyName.trim(),
            companyAddress: dto.gstDetails.companyAddress?.trim() || '',
            companyContactNumber: dto.gstDetails.companyContactNumber?.replace(/\D/g, '') || '',
            companyEmail: dto.gstDetails.companyEmail?.trim() || '',
          }
        : null,
      ssrSelections: validatedSsrs,
    };

    const booking = await this.prisma.$transaction(async (tx) => {
      // 1. Create Booking with exact TBO ResultIndex & offer reference (outbound + optional return)
      const newBooking = await tx.booking.create({
        data: {
          bookingReference: reference,
          customerId: customer.id,
          businessAccountId: bAccountId,
          status: BookingStatus.DRAFT,
          isLcc,
          ...(resolvedReturnResultIndex ? { returnIsLcc } : {}),
          origin,
          destination,
          departureDate: departureDateTime,
          returnDate: returnDateTime,
          totalProviderFare: providerBaseFare,
          totalTax: providerTaxes,
          totalMarkup,
          totalSellingPrice,
          currency,
          tboTraceId: dto.traceId,
          tboResultIndex: resolvedResultIndex,
          ...(resolvedReturnResultIndex ? { tboReturnResultIndex: resolvedReturnResultIndex } : {}),
          flightOfferId: flightOffer?.id || null,
          ...(returnFlightOffer?.id ? { returnFlightOfferId: returnFlightOffer.id } : {}),
          offerExpiresAt,
          contactEmail: dto.contact.email,
          contactPhone: `${dto.contact.countryCode}${dto.contact.phone}`,
          brandingSnapshot: { _bookingMeta: bookingMeta } as any,
        },
      });

      // 2. Create Segments (supports multi-segment connecting & round-trip flights)
      if (authoritativeSegments.length > 0) {
        for (const seg of authoritativeSegments) {
          const segDep = seg.departureTime ? new Date(seg.departureTime) : departureDateTime;
          const segArr = seg.arrivalTime
            ? new Date(seg.arrivalTime)
            : new Date(segDep.getTime() + (seg.durationMinutes || 120) * 60 * 1000);
          const tripInd = Number(seg.tripIndicator) === 2 ? 2 : 1;
          await tx.bookingSegment.create({
            data: {
              bookingId: newBooking.id,
              tripIndicator: tripInd,
              airlineCode: seg.airlineCode || airlineCode,
              airlineName: seg.airlineName || airlineName,
              flightNumber: seg.flightNumber || flightNumber,
              craft: seg.craft || undefined,
              originAirport: (seg.originAirport || (tripInd === 2 ? destination : origin))
                .slice(0, 3)
                .toUpperCase(),
              originTerminal: seg.originTerminal || undefined,
              destinationAirport: (
                seg.destinationAirport || (tripInd === 2 ? origin : destination)
              )
                .slice(0, 3)
                .toUpperCase(),
              destinationTerminal: seg.destinationTerminal || undefined,
              departureTime: segDep,
              arrivalTime: segArr,
              durationMinutes: Number(seg.durationMinutes) || 120,
              cabinClass: seg.cabinClass || 'ECONOMY',
              baggageAllowance: seg.baggageAllowance || undefined,
              cabinBaggage: seg.cabinBaggage || undefined,
            },
          });
        }
      } else {
        await tx.bookingSegment.create({
          data: {
            bookingId: newBooking.id,
            tripIndicator: 1,
            airlineCode,
            airlineName,
            flightNumber,
            originAirport: origin,
            destinationAirport: destination,
            departureTime: departureDateTime,
            arrivalTime: new Date(departureDateTime.getTime() + 2 * 60 * 60 * 1000),
            durationMinutes: 120,
            cabinClass: 'ECONOMY',
          },
        });
      }

      // 3. Create Passengers & Encrypted Passenger Documents
      const createdPassengers: any[] = [];
      for (let i = 0; i < dto.passengers.length; i++) {
        const p = dto.passengers[i];
        const isLead = Boolean(p.isLead) || (i === 0 && !dto.passengers.some((x) => x.isLead));
        const createdPassenger = await tx.passenger.create({
          data: {
            bookingId: newBooking.id,
            type: p.type as any,
            title: p.title,
            firstName: p.firstName,
            lastName: p.lastName,
            gender: p.gender,
            dateOfBirth: new Date(`${p.dateOfBirth}T00:00:00Z`),
            email: isLead ? dto.contact.email : undefined,
            contactNumber: isLead
              ? `${dto.contact.countryCode}${dto.contact.phone}`
              : undefined,
          },
        });
        createdPassengers.push(createdPassenger);

        if (p.passportNumber && p.passportNumber.trim() && (tx as any).passengerDocument?.create) {
          await tx.passengerDocument.create({
            data: {
              passengerId: createdPassenger.id,
              documentType: 'PASSPORT',
              documentNumberEncrypted: encryptDocumentNumber(p.passportNumber),
              expiryDate: p.passportExpiry ? new Date(`${p.passportExpiry}T00:00:00Z`) : null,
              issueCountry: p.passportIssueCountry
                ? p.passportIssueCountry.slice(0, 3).toUpperCase()
                : null,
            },
          });
        }
      }

      // 3b. Persist Selected SSRs (Meals, Baggage, Seats) linked to each Passenger
      if (validatedSsrs.length > 0 && (tx as any).bookingSSR?.create) {
        for (const ssr of validatedSsrs) {
          const targetPax = createdPassengers[ssr.passengerIndex];
          if (!targetPax) continue;
          await tx.bookingSSR.create({
            data: {
              bookingId: newBooking.id,
              passengerId: targetPax.id,
              ssrType: ssr.type as any,
              code: ssr.code,
              description:
                ssr.tripIndicator === 2
                  ? `[Return] ${ssr.description}`
                  : ssr.description,
              amount: roundMoney(ssr.price),
            },
          });
        }
      }

      // 4. Create Historical Price Breakdown Snapshot (includes SSR ancillary charges)
      await tx.bookingPriceBreakdown.create({
        data: {
          bookingId: newBooking.id,
          providerBaseFare,
          taxes: providerTaxes,
          providerCharges: totalSsrAmount,
          platformMarkup: totalMarkup,
          totalSellingPrice,
          currency,
        },
      });

      // 5. Initial Status History
      await tx.bookingStatusHistory.create({
        data: {
          bookingId: newBooking.id,
          fromStatus: BookingStatus.DRAFT,
          toStatus: BookingStatus.DRAFT,
          reason: resolvedReturnResultIndex
            ? `Round-trip passenger details submitted (OB=${resolvedResultIndex.slice(0, 24)}, IB=${resolvedReturnResultIndex.slice(0, 24)})`
            : `Initial passenger details submitted and verified (ResultIndex=${resolvedResultIndex.slice(0, 32)})`,
        },
      });

      return newBooking;
    });

    this.logger.log(
      `Booking draft created successfully with reference=${reference}, ResultIndex=${resolvedResultIndex.slice(0, 24)}${resolvedReturnResultIndex ? `, ReturnResultIndex=${resolvedReturnResultIndex.slice(0, 24)}` : ''}`,
    );

    return {
      id: booking.id,
      bookingReference: booking.bookingReference,
      status: booking.status,
      origin: booking.origin,
      destination: booking.destination,
      departureDate: departureDateStr,
      returnDate: returnDateStr,
      totalSellingPrice: Number(booking.totalSellingPrice),
      currency: booking.currency,
      tboResultIndex: resolvedResultIndex,
      ...(resolvedReturnResultIndex ? { tboReturnResultIndex: resolvedReturnResultIndex } : {}),
      offerExpiresAt: offerExpiresAt ? offerExpiresAt.toISOString() : null,
      passengerCount: dto.passengers.length,
      contact: dto.contact,
      createdAt: booking.createdAt.toISOString(),
    };
  }

  /**
   * Final Review, Payment Settlement, and Provider Ticketing Workflow
   */
  async confirmAndIssueBooking(dto: ConfirmBookingInput, requestingUser?: any) {
    this.logger.log(
      `Processing booking confirmation and payment for reference: ${dto.bookingReference}`,
    );

    const booking = await this.prisma.booking.findUnique({
      where: { bookingReference: dto.bookingReference },
      include: {
        passengers: { include: { document: true } },
        segments: { orderBy: { departureTime: 'asc' } },
        priceBreakdown: true,
        customer: { include: { memberships: { include: { businessAccount: true } } } },
        businessAccount: true,
        flightOffer: true,
        returnFlightOffer: true,
        payments: true,
        walletReservation: true,
        providerBooking: true,
        tickets: true,
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with reference ${dto.bookingReference} not found.`);
    }

    if (requestingUser) {
      this.eticketPdfService.assertBookingAccess(booking, requestingUser);
    }

    // Idempotency guard: never re-charge or re-ticket already settled/pending bookings
    if (
      booking.status === BookingStatus.TICKETED ||
      booking.status === BookingStatus.PENDING_VERIFICATION ||
      booking.status === BookingStatus.PAYMENT_CONFIRMED ||
      booking.status === BookingStatus.PROCESSING ||
      booking.status === BookingStatus.BOOKED ||
      booking.status === BookingStatus.TICKETING
    ) {
      this.logger.log(
        `Idempotent confirm call for ${booking.bookingReference}: already in status ${booking.status}`,
      );
      return this.formatBookingSummaryWithProviderTx(booking, requestingUser);
    }

    if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.FAILED) {
      throw new BadRequestException(
        `Booking ${booking.bookingReference} cannot be confirmed because its status is ${booking.status}.`,
      );
    }

    // Reject expired draft offers before calling provider or debiting funds
    if (booking.offerExpiresAt && booking.offerExpiresAt < new Date()) {
      throw new BadRequestException(
        'This flight reservation offer has expired. Please perform a new flight search to lock a fresh fare.',
      );
    }

    await this.assertStagingIsolationIfRequired();

    // 1. Validate payment method & account eligibility BEFORE checking provider ticketing or debiting funds
    const businessAccount =
      booking.businessAccount || booking.customer?.memberships?.[0]?.businessAccount || null;
    if (dto.paymentMethod === 'BUSINESS_WALLET') {
      if (businessAccount && businessAccount.type !== 'INDIVIDUAL') {
        if (businessAccount.status && businessAccount.status !== 'ACTIVE') {
          throw new ForbiddenException(
            `Business account is ${businessAccount.status} and cannot confirm new bookings.`,
          );
        }
      } else if (requestingUser?.role !== 'SUPER_ADMIN') {
        throw new BadRequestException(
          'No active Travel Agency or Corporate business account associated with this booking.',
        );
      }
    } else {
      const existingVerifiedPayment = (booking.payments || []).find(
        (p: any) => p.status === 'SUCCESS',
      );
      if (!existingVerifiedPayment) {
        throw new BadRequestException(
          'Online payment gateway is not enabled. Only authorized Travel Agency / Corporate Business Wallet and Super Admin provider-wallet bookings are currently supported.',
        );
      }
    }

    const totalAmount = Number(booking.totalSellingPrice);
    const appEnv = getAppEnvironmentConfig();
    const tboConfig = getTboConfig();
    if (appEnv.isStaging && tboConfig.liveTicketingEnabled) {
      throw new ForbiddenException(
        'TBO_LIVE_TICKETING_ENABLED must remain false in STAGING. Use TBO_STAGING_DEMO_TICKETING_ENABLED=true.',
      );
    }
    const liveTicketingEnabled = canExecuteTicketing(tboConfig);
    const isStagingDemo = appEnv.isStaging || isStagingDemoTicketing(tboConfig);

    // 2. Never reserve or debit wallet funds if ticketing is disabled in the current environment
    if (!liveTicketingEnabled) {
      throw new ServiceUnavailableException(
        `Provider ticketing is currently disabled in ${appEnv.appEnvironment} / ${tboConfig.environment} mode. No wallet funds were reserved or debited.`,
      );
    }

    // Validate selected ResultIndex (and return ResultIndex if split RT) BEFORE FareQuote / wallet debit
    const selectedResultIndex = booking.tboResultIndex || booking.flightOffer?.resultIndex || null;
    const selectedReturnResultIndex =
      booking.tboReturnResultIndex || booking.returnFlightOffer?.resultIndex || null;
    if (!selectedResultIndex) {
      throw new BadRequestException(
        'Cannot execute live ticketing: booking does not have a valid provider ResultIndex.',
      );
    }

    // Enforce staging wallet isolation before calling FareQuote or starting DB transaction
    if (dto.paymentMethod === 'BUSINESS_WALLET' && isStagingDemo) {
      if (businessAccount && businessAccount.type !== 'INDIVIDUAL') {
        if (
          !tboConfig.demoBusinessAccountCode ||
          businessAccount.code !== tboConfig.demoBusinessAccountCode
        ) {
          throw new ForbiddenException(
            'Staging demo ticketing is restricted to the designated TBO_DEMO_BUSINESS_ACCOUNT_CODE test account. Real agency/corporate wallets are blocked in STAGING.',
          );
        }
      } else if (requestingUser?.role === 'SUPER_ADMIN') {
        throw new ForbiddenException(
          'Super Admin direct ProviderWallet debits are blocked in STAGING demo mode. Use the designated TBO_DEMO_BUSINESS_ACCOUNT_CODE test account instead.',
        );
      }
    }

    // 3. Re-quote live fare for BOTH outbound and return legs BEFORE reserving or debiting any wallet funds
    let outboundQuotedFare: any = null;
    let returnQuotedFare: any = null;
    try {
      const obQuoteRes: any = await this.tboClient.fareQuote(
        booking.tboTraceId,
        selectedResultIndex,
        'redacted-logs',
        { bookingId: booking.id, bookingReference: booking.bookingReference },
      );
      const obData = obQuoteRes?.Response;
      if (!obData || obData.ResponseStatus !== 1 || !obData.Results) {
        const reason =
          obData?.Error?.ErrorMessage ||
          'Selected outbound flight offer expired or became unavailable at FareQuote before ticketing.';
        throw new BadRequestException(`Outbound: ${reason}`);
      }
      outboundQuotedFare = obData.Results;

      let ibData: any = null;
      if (selectedReturnResultIndex) {
        const ibQuoteRes: any = await this.tboClient.fareQuote(
          booking.tboTraceId,
          selectedReturnResultIndex,
          'redacted-logs',
          { bookingId: booking.id, bookingReference: booking.bookingReference },
        );
        ibData = ibQuoteRes?.Response;
        if (!ibData || ibData.ResponseStatus !== 1 || !ibData.Results) {
          const reason =
            ibData?.Error?.ErrorMessage ||
            'Selected return flight offer expired or became unavailable at FareQuote before ticketing.';
          throw new BadRequestException(`Return: ${reason}`);
        }
        returnQuotedFare = ibData.Results;
      }

      // Enforce pre-ticketing price-change protection for BOTH outbound and inbound legs before touching wallets
      const extractProviderTotal = (res: any): number => {
        const fare = res?.Fare;
        if (!fare) return 0;
        const base = Number(fare.BaseFare || 0);
        const tax = Number(fare.Tax || 0);
        const other = Number(fare.OtherCharges || 0);
        const itemized = Math.round((base + tax + other) * 100) / 100;
        const published = Math.round(Number(fare.PublishedFare || 0) * 100) / 100;
        return published > itemized + 0.01 ? published : itemized;
      };
      const quotedProviderTotal =
        extractProviderTotal(outboundQuotedFare) +
        (returnQuotedFare ? extractProviderTotal(returnQuotedFare) : 0);
      const bookedProviderTotal =
        Math.round((Number(booking.totalProviderFare || 0) + Number(booking.totalTax || 0)) * 100) /
        100;
      const outboundPriceChanged = Boolean(obData.IsPriceChanged);
      const inboundPriceChanged = Boolean(ibData?.IsPriceChanged);
      const priceIncreased =
        bookedProviderTotal > 0 && quotedProviderTotal > bookedProviderTotal + 1;

      if (outboundPriceChanged || inboundPriceChanged || priceIncreased) {
        const legLabel =
          outboundPriceChanged && inboundPriceChanged
            ? 'outbound and return'
            : inboundPriceChanged
              ? 'return'
              : outboundPriceChanged
                ? 'outbound'
                : 'selected';
        const reason = `Airline fare changed on ${legLabel} flight before ticketing (previous provider total ${bookedProviderTotal}, updated ${quotedProviderTotal}). No wallet funds were charged. Please review and confirm the updated fare.`;
        throw new BadRequestException(reason);
      }
    } catch (err: any) {
      if (err instanceof BadRequestException || err instanceof ForbiddenException) {
        throw err;
      }
      this.logger.error(
        `Pre-ticketing FareQuote error for ${booking.bookingReference}: ${err?.message}. Aborting before wallet debit.`,
      );
      throw new ServiceUnavailableException(
        `Unable to verify live fare with provider (${err?.message || 'FareQuote failed'}). No wallet funds were reserved or debited. Please retry.`,
      );
    }

    // 4. Process Payment / Wallet inside an atomic database transaction (ONLY after FareQuote succeeds)
    let concurrentAlreadyConfirmed = false;
    await this.prisma.$transaction(async (tx) => {
      // In-transaction idempotency guard against simultaneous confirmation requests
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM bookings WHERE id = ${booking.id}::uuid FOR UPDATE`;
      }
      if (typeof (tx.booking as any).updateMany === 'function') {
        const lockTransition = await (tx.booking as any).updateMany({
          where: {
            id: booking.id,
            status: { in: [BookingStatus.DRAFT, BookingStatus.PENDING_PAYMENT] },
          },
          data: { status: BookingStatus.PAYMENT_CONFIRMED },
        });
        if (!lockTransition || lockTransition.count !== 1) {
          concurrentAlreadyConfirmed = true;
          return;
        }
      }

      if (dto.paymentMethod === 'BUSINESS_WALLET') {
        if (businessAccount && businessAccount.type !== 'INDIVIDUAL') {
          // Reserve balance and record double-entry ledger entries
          await this.walletService.reserveWalletBalance(
            tx,
            businessAccount.id,
            booking.id,
            totalAmount,
          );
        } else if (requestingUser?.role === 'SUPER_ADMIN') {
          // Super Admin Direct Booking settled directly from Central Provider Wallet (0% Markup; includes SSR providerCharges)
          const ssrProviderCharges = Number(booking.priceBreakdown?.providerCharges || 0);
          const providerFare =
            roundMoney(
              Number(booking.totalProviderFare || 0) +
                Number(booking.totalTax || 0) +
                ssrProviderCharges,
            ) || totalAmount;
          const markup = roundMoney(Number(booking.totalMarkup || 0));
          await (this.walletService as any)?.debitProviderWalletForDirectBooking?.(
            tx,
            booking.id,
            providerFare,
            totalAmount,
            markup,
            { requireSufficientUnallocated: true },
          );
        } else {
          throw new BadRequestException(
            'No active Travel Agency or Corporate business account associated with this booking.',
          );
        }
      } else {
        const existingVerifiedPayment = (booking.payments || []).find(
          (p: any) => p.status === 'SUCCESS',
        );
        if (!existingVerifiedPayment) {
          throw new BadRequestException(
            'Online payment gateway is not enabled. Only authorized Travel Agency / Corporate Business Wallet and Super Admin provider-wallet bookings are currently supported.',
          );
        }
      }

      // Ensure status is PAYMENT_CONFIRMED when updateMany is not mocked in unit tests
      if (typeof (tx.booking as any).updateMany !== 'function') {
        await tx.booking.update({
          where: { id: booking.id },
          data: { status: BookingStatus.PAYMENT_CONFIRMED },
        });
      }

      await tx.bookingStatusHistory.create({
        data: {
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: BookingStatus.PAYMENT_CONFIRMED,
          reason: `Payment verified via ${dto.paymentMethod}. Ledger entries balanced.`,
        },
      });
    });

    if (concurrentAlreadyConfirmed) {
      this.logger.log(
        `Idempotent in-transaction confirm guard triggered for ${booking.bookingReference}; returning current state.`,
      );
      return this.loadFormattedBooking(booking.id, requestingUser);
    }

    // 5. Provider Booking & Ticketing Execution (strictly server-side controlled)
    this.logger.log(
      `Live TBO Ticketing authorized for booking=${booking.bookingReference}, TraceId=${booking.tboTraceId}, ResultIndex=${selectedResultIndex.slice(0, 24)}${selectedReturnResultIndex ? `, ReturnResultIndex=${selectedReturnResultIndex.slice(0, 24)}` : ''}`,
    );

    let obResult: {
      providerData: any;
      extracted: ReturnType<BookingsService['extractProviderTicketingResult']>;
    } | null = null;
    let ibResult: {
      providerData: any;
      extracted: ReturnType<BookingsService['extractProviderTicketingResult']>;
    } | null = null;

    try {
      const obConfirmedIdx = outboundQuotedFare?.ResultIndex || selectedResultIndex;
      const obPassengers = this.buildTboPassengersForLeg(booking, outboundQuotedFare, 1);
      const outboundIsLcc =
        outboundQuotedFare?.IsLCC !== undefined
          ? Boolean(outboundQuotedFare.IsLCC)
          : Boolean(booking.isLcc);
      obResult = await this.executeSingleLegTicketing({
        traceId: booking.tboTraceId,
        resultIndex: obConfirmedIdx,
        isLcc: outboundIsLcc,
        agentReferenceNo: selectedReturnResultIndex
          ? `${booking.bookingReference}-OB`
          : booking.bookingReference,
        passengers: obPassengers,
        booking,
        leg: 'OUTBOUND',
      });

      if (obResult.extracted.pnr) {
        await this.prisma.booking.update({
          where: { id: booking.id },
          data: {
            tboPnr: obResult.extracted.pnr,
            tboBookingId: obResult.extracted.tboBookingId || undefined,
          },
        });
      }

      if (!obResult.extracted.isConfirmedTicketed) {
        const pendingReason = obResult.extracted.isPartiallyTicketed
          ? `Partial outbound ticket issuance detected (${obResult.extracted.ticketNumbers.length}/${(booking.passengers || []).length} passengers ticketed).`
          : obResult.extracted.isInProgress
            ? 'Outbound TBO TicketStatus=5 (InProgress); awaiting final airline ticket issuance.'
            : obResult.extracted.errorMessage ||
              'Outbound TBO Ticket response did not confirm verified ticket numbers for all passengers.';
        throw new Error(pendingReason);
      }

      if (selectedReturnResultIndex) {
        const ibConfirmedIdx = returnQuotedFare?.ResultIndex || selectedReturnResultIndex;
        const ibPassengers = this.buildTboPassengersForLeg(booking, returnQuotedFare, 2);
        const returnIsLcc =
          returnQuotedFare?.IsLCC !== undefined
            ? Boolean(returnQuotedFare.IsLCC)
            : booking.returnIsLcc !== null && booking.returnIsLcc !== undefined
              ? Boolean(booking.returnIsLcc)
              : Boolean(booking.isLcc);

        ibResult = await this.executeSingleLegTicketing({
          traceId: booking.tboTraceId,
          resultIndex: ibConfirmedIdx,
          isLcc: returnIsLcc,
          agentReferenceNo: `${booking.bookingReference}-IB`,
          passengers: ibPassengers,
          booking,
          leg: 'RETURN',
        });

        if (ibResult.extracted.pnr) {
          await this.prisma.booking.update({
            where: { id: booking.id },
            data: {
              tboReturnPnr: ibResult.extracted.pnr,
              tboReturnBookingId: ibResult.extracted.tboBookingId || undefined,
            },
          });
        }

        if (!ibResult.extracted.isConfirmedTicketed) {
          const pendingReason = ibResult.extracted.isPartiallyTicketed
            ? `Partial return ticket issuance detected (${ibResult.extracted.ticketNumbers.length}/${(booking.passengers || []).length} passengers ticketed).`
            : ibResult.extracted.isInProgress
              ? 'Return TBO TicketStatus=5 (InProgress); awaiting final airline ticket issuance.'
              : ibResult.extracted.errorMessage ||
                'Return TBO Ticket response did not confirm verified ticket numbers for all passengers.';
          throw new Error(pendingReason);
        }
      }

      await this.finalizeTicketedBooking(
        booking,
        obResult.extracted,
        selectedReturnResultIndex
          ? { outbound: obResult.providerData, return: ibResult?.providerData }
          : obResult.providerData,
        dto.paymentMethod,
        ibResult?.extracted,
      );
    } catch (err: any) {
      this.logger.error(
        `Provider ticketing incomplete/error for ${booking.bookingReference}: ${err.message}. Calling GetBookingDetails verification without retrying Ticket.`,
      );
      // Verify via GetBookingDetails without blindly retrying Book or Ticket issuance
      try {
        const freshBooking = await this.prisma.booking.findUnique({
          where: { id: booking.id },
          select: {
            tboPnr: true,
            tboBookingId: true,
            tboReturnPnr: true,
            tboReturnBookingId: true,
          },
        });
        const isSplitReturnFailure = Boolean(
          selectedReturnResultIndex && obResult?.extracted?.isConfirmedTicketed,
        );
        const targetPnr = isSplitReturnFailure
          ? freshBooking?.tboReturnPnr || booking.tboReturnPnr || undefined
          : freshBooking?.tboPnr || booking.tboPnr || undefined;
        const targetBookingId = isSplitReturnFailure
          ? freshBooking?.tboReturnBookingId || booking.tboReturnBookingId || undefined
          : freshBooking?.tboBookingId || booking.tboBookingId || undefined;

        if (targetPnr || targetBookingId) {
          const detailRes = await this.tboClient.getBookingDetails({
            traceId: booking.tboTraceId,
            pnr: targetPnr,
            bookingId: targetBookingId,
          });
          const reconciled = this.extractProviderTicketingResult(detailRes, booking);
          if (!selectedReturnResultIndex && reconciled.pnr && reconciled.isConfirmedTicketed) {
            await this.finalizeTicketedBooking(booking, reconciled, detailRes, dto.paymentMethod);
          } else if (
            isSplitReturnFailure &&
            obResult?.extracted?.isConfirmedTicketed &&
            reconciled.pnr &&
            reconciled.isConfirmedTicketed
          ) {
            await this.finalizeTicketedBooking(
              booking,
              obResult.extracted,
              { outbound: obResult.providerData, return: detailRes },
              dto.paymentMethod,
              reconciled,
            );
          } else {
            await this.markPendingVerification(
              booking.id,
              BookingStatus.PAYMENT_CONFIRMED,
              `Provider ticketing uncertain (${err.message}); awaiting automated/admin reconciliation.`,
            );
          }
        } else {
          await this.markPendingVerification(
            booking.id,
            BookingStatus.PAYMENT_CONFIRMED,
            `Provider ticketing uncertain (${err.message}); awaiting automated/admin reconciliation.`,
          );
        }
      } catch (reconcileErr: any) {
        await this.markPendingVerification(
          booking.id,
          BookingStatus.PAYMENT_CONFIRMED,
          `Provider ticketing timeout & reconciliation unavailable (${reconcileErr?.message || err.message}); held safely in PENDING_VERIFICATION.`,
        );
      }
    }

    return this.loadFormattedBooking(booking.id, requestingUser);
  }

  private assertPassengerAgesForTravelDates(
    passengers: Array<{ type: PassengerType; dateOfBirth: string; firstName: string; lastName: string }>,
    outboundDateStr: string,
    returnDateStr?: string | null,
  ) {
    for (const pax of passengers) {
      const obCheck = validatePassengerAgeForTravelDate(pax.type, pax.dateOfBirth, outboundDateStr);
      if (!obCheck.valid) {
        throw new BadRequestException(
          `Passenger ${pax.firstName} ${pax.lastName}: ${obCheck.reason}`,
        );
      }
      if (returnDateStr) {
        const ibCheck = validatePassengerAgeForTravelDate(pax.type, pax.dateOfBirth, returnDateStr);
        if (!ibCheck.valid) {
          throw new BadRequestException(
            `Passenger ${pax.firstName} ${pax.lastName} (Return ${returnDateStr}): ${ibCheck.reason}`,
          );
        }
      }
    }
  }

  private async verifyAndResolveSsrSelections(params: {
    traceId: string;
    outboundResultIndex: string;
    returnResultIndex?: string | null;
    passengers: Array<{ type: PassengerType; firstName: string; lastName: string }>;
    ssrSelections: SSRSelectionInput[];
    outboundCatalog?: ParsedTboSsrCatalog | null;
    returnCatalog?: ParsedTboSsrCatalog | null;
    outboundSegments?: any[];
    returnSegments?: any[];
  }): Promise<SSRSelectionInput[]> {
    const {
      traceId,
      outboundResultIndex,
      returnResultIndex,
      passengers,
      ssrSelections,
      outboundSegments = [],
      returnSegments = [],
    } = params;
    if (!Array.isArray(ssrSelections) || ssrSelections.length === 0) {
      return [];
    }

    const seenPaxTypePerLeg = new Set<string>();
    const seenSeatPerLeg = new Set<string>();

    // Structural, segment-bound & passenger-eligibility checks before any provider lookup
    for (const ssr of ssrSelections) {
      if (ssr.passengerIndex < 0 || ssr.passengerIndex >= passengers.length) {
        throw new BadRequestException(
          `Invalid SSR selection: passengerIndex ${ssr.passengerIndex} is out of bounds.`,
        );
      }
      const pax = passengers[ssr.passengerIndex];
      if (
        pax.type === PassengerType.INFANT &&
        (ssr.type === SSRType.SEAT || ssr.type === SSRType.BAGGAGE)
      ) {
        throw new BadRequestException(
          `Invalid SSR selection: Infants (${pax.firstName} ${pax.lastName}) cannot be assigned ${ssr.type} SSRs.`,
        );
      }
      const tripInd = Number(ssr.tripIndicator || 1);
      if (tripInd === 2 && !returnResultIndex) {
        throw new BadRequestException(
          'Invalid SSR selection: Return-leg SSR selected for a one-way or non-split booking.',
        );
      }
      const segIdx = ssr.segmentIndex ?? 0;
      if (!Number.isInteger(segIdx) || segIdx < 0) {
        throw new BadRequestException(
          `Invalid SSR selection: segmentIndex ${ssr.segmentIndex} must be a non-negative integer.`,
        );
      }
      const legSegments = tripInd === 2 ? returnSegments : outboundSegments;
      if (legSegments.length > 0) {
        if (segIdx >= legSegments.length) {
          throw new BadRequestException(
            `Invalid SSR selection: segmentIndex ${segIdx} is out of bounds for leg ${tripInd} (${legSegments.length} segment(s)).`,
          );
        }
        const targetSeg = legSegments[segIdx];
        if (targetSeg?.tripIndicator !== undefined && Number(targetSeg.tripIndicator) !== tripInd) {
          throw new BadRequestException(
            `Invalid SSR selection: segment ${segIdx} does not belong to leg ${tripInd}.`,
          );
        }
        const segOrigin = targetSeg?.originAirport?.trim().toUpperCase();
        const segDest = targetSeg?.destinationAirport?.trim().toUpperCase();
        if (ssr.origin && segOrigin && ssr.origin.trim().toUpperCase() !== segOrigin) {
          throw new BadRequestException(
            `Invalid SSR selection: origin ${ssr.origin} does not match segment ${segIdx} origin ${segOrigin}.`,
          );
        }
        if (ssr.destination && segDest && ssr.destination.trim().toUpperCase() !== segDest) {
          throw new BadRequestException(
            `Invalid SSR selection: destination ${ssr.destination} does not match segment ${segIdx} destination ${segDest}.`,
          );
        }
      }
      if (!ssr.code?.trim() || Number(ssr.price) < 0 || !Number.isFinite(Number(ssr.price))) {
        throw new BadRequestException(
          `Invalid SSR selection code or price for passenger ${pax.firstName} ${pax.lastName}.`,
        );
      }

      const paxTypeKey = `${tripInd}:${segIdx}:${ssr.passengerIndex}:${ssr.type}`;
      if (seenPaxTypePerLeg.has(paxTypeKey)) {
        throw new BadRequestException(
          `Duplicate ${ssr.type} SSR selection for passenger ${pax.firstName} ${pax.lastName} on leg ${tripInd} segment ${segIdx}.`,
        );
      }
      seenPaxTypePerLeg.add(paxTypeKey);

      if (ssr.type === SSRType.SEAT) {
        const seatKey = `${tripInd}:${segIdx}:${ssr.code.trim().toUpperCase()}`;
        if (seenSeatPerLeg.has(seatKey)) {
          throw new BadRequestException(
            `Seat ${ssr.code} cannot be assigned to multiple passengers on the same flight segment.`,
          );
        }
        seenSeatPerLeg.add(seatKey);
      }
    }

    const loadLegCatalog = async (tripInd: number): Promise<ParsedTboSsrCatalog> => {
      const cached = tripInd === 2 ? params.returnCatalog : params.outboundCatalog;
      if (cached && cached.hasAncillaries) {
        return cached;
      }
      const legResultIndex = tripInd === 2 ? returnResultIndex : outboundResultIndex;
      if (!legResultIndex || typeof (this.tboClient as any)?.ssr !== 'function') {
        throw new BadRequestException(
          `Unable to verify ${tripInd === 2 ? 'return' : 'outbound'} SSR availability with provider.`,
        );
      }
      const ssrResponse = await this.tboClient.ssr(traceId, legResultIndex, 'redacted-logs');
      const parsed = parseTboSsrResponse(ssrResponse);
      if (!parsed.hasAncillaries) {
        throw new BadRequestException(
          `No ${tripInd === 2 ? 'return' : 'outbound'} SSR ancillaries are available for the selected flight.`,
        );
      }
      return parsed;
    };

    const catalogCache = new Map<number, ParsedTboSsrCatalog>();
    const resolvedSelections: SSRSelectionInput[] = [];

    for (const ssr of ssrSelections) {
      const tripInd = Number(ssr.tripIndicator || 1);
      const segIdx = ssr.segmentIndex ?? 0;
      const legSegments = tripInd === 2 ? returnSegments : outboundSegments;
      const targetSeg = legSegments[segIdx] || null;
      const segOrigin = targetSeg?.originAirport?.trim().toUpperCase() || null;
      const segDest = targetSeg?.destinationAirport?.trim().toUpperCase() || null;

      if (!catalogCache.has(tripInd)) {
        catalogCache.set(tripInd, await loadLegCatalog(tripInd));
      }
      const catalog = catalogCache.get(tripInd)!;
      const codeUpper = ssr.code.trim().toUpperCase();

      const matchesSegment = (item: any) => {
        if (!segOrigin || !segDest || !item?.origin || !item?.destination) return true;
        return (
          item.origin.trim().toUpperCase() === segOrigin &&
          item.destination.trim().toUpperCase() === segDest
        );
      };

      let matched: any = null;
      if (ssr.type === SSRType.MEAL) {
        matched =
          catalog.meals.find((m) => m.code.trim().toUpperCase() === codeUpper && matchesSegment(m)) ||
          (legSegments.length <= 1 ? catalog.meals.find((m) => m.code.trim().toUpperCase() === codeUpper) : null);
      } else if (ssr.type === SSRType.BAGGAGE) {
        matched =
          catalog.baggage.find((b) => b.code.trim().toUpperCase() === codeUpper && matchesSegment(b)) ||
          (legSegments.length <= 1 ? catalog.baggage.find((b) => b.code.trim().toUpperCase() === codeUpper) : null);
      } else if (ssr.type === SSRType.SEAT) {
        matched =
          catalog.seats.find(
            (s) =>
              s.code.trim().toUpperCase() === codeUpper &&
              (s.availablityType === undefined || Number(s.availablityType) === 1) &&
              matchesSegment(s),
          ) ||
          (legSegments.length <= 1
            ? catalog.seats.find(
                (s) =>
                  s.code.trim().toUpperCase() === codeUpper &&
                  (s.availablityType === undefined || Number(s.availablityType) === 1),
              )
            : null);
      }

      if (!matched) {
        throw new BadRequestException(
          `Selected ${ssr.type} SSR (${ssr.code}) is unavailable or invalid for leg ${tripInd} segment ${segIdx}.`,
        );
      }

      if (
        ssr.origin &&
        matched.origin &&
        ssr.origin.trim().toUpperCase() !== matched.origin.trim().toUpperCase()
      ) {
        throw new BadRequestException(
          `Selected ${ssr.type} SSR (${ssr.code}) origin ${ssr.origin} does not match flight segment ${matched.origin}.`,
        );
      }
      if (
        ssr.destination &&
        matched.destination &&
        ssr.destination.trim().toUpperCase() !== matched.destination.trim().toUpperCase()
      ) {
        throw new BadRequestException(
          `Selected ${ssr.type} SSR (${ssr.code}) destination ${ssr.destination} does not match flight segment ${matched.destination}.`,
        );
      }

      const trustedPrice = roundMoney(Number(matched.price || 0));
      const clientPrice = roundMoney(Number(ssr.price));
      if (Math.abs(clientPrice - trustedPrice) > 0.01) {
        throw new BadRequestException(
          `SSR price mismatch for ${ssr.type} (${ssr.code}): submitted ${clientPrice}, provider price is ${trustedPrice}.`,
        );
      }

      resolvedSelections.push({
        passengerIndex: ssr.passengerIndex,
        segmentIndex: ssr.segmentIndex ?? 0,
        tripIndicator: tripInd,
        type: ssr.type,
        code: matched.code,
        description: matched.description || ssr.description,
        price: trustedPrice,
        currency: matched.currency || ssr.currency || 'INR',
        origin: matched.origin || ssr.origin,
        destination: matched.destination || ssr.destination,
        weight: matched.weight ?? ssr.weight,
        wayType: matched.wayType ?? ssr.wayType,
        airlineCode: matched.airlineCode || ssr.airlineCode,
        flightNumber: matched.flightNumber || ssr.flightNumber,
        rowNo: matched.rowNo ?? ssr.rowNo,
        seatNo: matched.seatNo ?? ssr.seatNo,
        seatType: matched.seatType ?? ssr.seatType,
        seatWayType: matched.seatWayType ?? ssr.seatWayType,
      });
    }

    return resolvedSelections;
  }

  buildTboPassengersForLeg(booking: any, quotedFare: any, tripIndicator: 1 | 2 = 1) {
    const fareBreakdownByPaxType = new Map<number, any>();
    for (const fb of quotedFare?.FareBreakdown || []) {
      if (fb?.PassengerType) {
        fareBreakdownByPaxType.set(Number(fb.PassengerType), fb);
      }
    }

    const bookingMeta = (booking.brandingSnapshot as any)?._bookingMeta || null;
    const passengerMetaList: any[] = Array.isArray(bookingMeta?.passengerMeta)
      ? bookingMeta.passengerMeta
      : [];
    const ssrSelections: SSRSelectionInput[] = Array.isArray(bookingMeta?.ssrSelections)
      ? bookingMeta.ssrSelections
      : [];

    // Resolve company GST strictly from booking GST override or B2B BusinessAccount (never passenger identity)
    const ba = booking.businessAccount;
    const resolvedGstDetails =
      bookingMeta?.gstDetails?.gstNumber
        ? bookingMeta.gstDetails
        : ba && ba.type !== 'INDIVIDUAL' && ba.gstNumber
          ? {
              gstNumber: ba.gstNumber,
              companyName: ba.legalName || ba.name,
              companyAddress: ba.registeredAddress || ba.address || '',
              companyContactNumber: ba.contactPhone || '',
              companyEmail: ba.contactEmail || '',
            }
          : undefined;

    const passengers: any[] = booking.passengers || [];
    const decryptedPans: Array<string | undefined> = passengers.map((_: any, idx: number) => {
      const enc = passengerMetaList[idx]?.panEncrypted;
      if (!enc) return undefined;
      try {
        return decryptDocumentNumber(enc);
      } catch {
        return undefined;
      }
    });

    // Identify lead adult index
    let leadAdultIdx = passengers.findIndex(
      (p: any, idx: number) => p.type === PassengerType.ADULT && passengerMetaList[idx]?.isLead,
    );
    if (leadAdultIdx === -1) {
      leadAdultIdx = passengers.findIndex((p: any) => p.type === PassengerType.ADULT);
    }
    if (leadAdultIdx === -1) leadAdultIdx = 0;

    return passengers.map((p: any, idx: number) => {
      const paxType = (
        p.type === PassengerType.ADULT ? 1 : p.type === PassengerType.CHILD ? 2 : 3
      ) as 1 | 2 | 3;
      const fb = fareBreakdownByPaxType.get(paxType);
      const paxCount = Math.max(1, Number(fb?.PassengerCount || 1));
      const perPaxBase = fb
        ? roundMoney(Number(fb.BaseFare || 0) / paxCount)
        : roundMoney(Number(booking.totalProviderFare) / Math.max(1, passengers.length));
      const perPaxTax = fb
        ? roundMoney(Number(fb.Tax || 0) / paxCount)
        : roundMoney(Number(booking.totalTax) / Math.max(1, passengers.length));

      let passportNo = '';
      if (p.document?.documentNumberEncrypted) {
        try {
          passportNo = decryptDocumentNumber(p.document.documentNumberEncrypted);
        } catch {
          passportNo = '';
        }
      }

      // P2: Map Infant-to-Adult GuardianDetails for both OB and IB legs
      let guardianDetails:
        | { Title: string; FirstName: string; LastName: string; PAN?: string }
        | undefined;
      if (paxType === 3) {
        const metaAssocIdx = passengerMetaList[idx]?.associatedAdultIndex;
        let adultIdx =
          typeof metaAssocIdx === 'number' && passengers[metaAssocIdx]?.type === PassengerType.ADULT
            ? metaAssocIdx
            : passengers.findIndex((x: any) => x.type === PassengerType.ADULT);
        if (adultIdx >= 0 && passengers[adultIdx]) {
          const guardian = passengers[adultIdx];
          guardianDetails = {
            Title: guardian.title,
            FirstName: guardian.firstName,
            LastName: guardian.lastName,
            ...(decryptedPans[adultIdx] ? { PAN: decryptedPans[adultIdx] } : {}),
          };
        }
      }

      // P1: Map leg-specific & passenger-specific SSRs into TBO Baggage / MealDynamic / SeatDynamic arrays
      const legPaxSsrs = ssrSelections.filter(
        (s) => s.passengerIndex === idx && Number(s.tripIndicator || 1) === tripIndicator,
      );
      const baggage =
        paxType !== 3
          ? legPaxSsrs
              .filter((s) => s.type === SSRType.BAGGAGE)
              .map((s) => ({
                AirlineCode: s.airlineCode,
                FlightNumber: s.flightNumber,
                WayType: s.wayType ?? tripIndicator,
                Code: s.code,
                Description: s.description,
                Weight: s.weight ?? 0,
                Currency: s.currency || booking.currency || 'INR',
                Price: roundMoney(s.price),
                Origin: s.origin || (tripIndicator === 2 ? booking.destination : booking.origin),
                Destination: s.destination || (tripIndicator === 2 ? booking.origin : booking.destination),
              }))
          : undefined;
      const mealDynamic = legPaxSsrs
        .filter((s) => s.type === SSRType.MEAL)
        .map((s) => ({
          AirlineCode: s.airlineCode,
          FlightNumber: s.flightNumber,
          WayType: s.wayType ?? tripIndicator,
          Code: s.code,
          AirlineDescription: s.description,
          Quantity: 1,
          Currency: s.currency || booking.currency || 'INR',
          Price: roundMoney(s.price),
          Origin: s.origin || (tripIndicator === 2 ? booking.destination : booking.origin),
          Destination: s.destination || (tripIndicator === 2 ? booking.origin : booking.destination),
        }));
      const seatDynamic =
        paxType !== 3
          ? legPaxSsrs
              .filter((s) => s.type === SSRType.SEAT)
              .map((s) => ({
                AirlineCode: s.airlineCode,
                FlightNumber: s.flightNumber,
                Origin: s.origin || (tripIndicator === 2 ? booking.destination : booking.origin),
                Destination: s.destination || (tripIndicator === 2 ? booking.origin : booking.destination),
                AvailablityType: 1,
                Code: s.code,
                RowNo: s.rowNo,
                SeatNo: s.seatNo,
                SeatType: s.seatType ?? 1,
                SeatWayType: s.seatWayType ?? tripIndicator,
                Currency: s.currency || booking.currency || 'INR',
                Price: roundMoney(s.price),
              }))
          : undefined;

      const isLeadPax = idx === leadAdultIdx;

      return {
        paxType,
        title: p.title,
        firstName: p.firstName,
        lastName: p.lastName,
        gender: (p.gender === 'MALE' ? 1 : 2) as 1 | 2,
        dateOfBirth: `${p.dateOfBirth.toISOString().split('T')[0]}T00:00:00`,
        passportNo,
        passportExpiry: p.document?.expiryDate
          ? `${p.document.expiryDate.toISOString().split('T')[0]}T00:00:00`
          : '',
        ...(decryptedPans[idx] ? { pan: decryptedPans[idx] } : {}),
        ...(guardianDetails ? { guardianDetails } : {}),
        ...(isLeadPax && resolvedGstDetails ? { gstDetails: resolvedGstDetails } : {}),
        ...(baggage && baggage.length > 0 ? { baggage } : {}),
        ...(mealDynamic && mealDynamic.length > 0 ? { mealDynamic } : {}),
        ...(seatDynamic && seatDynamic.length > 0 ? { seatDynamic } : {}),
        addressLine1: booking.customer?.addressLine1 || 'OneWorld Travel Plaza',
        city: booking.customer?.city || 'New Delhi',
        countryCode: 'IN',
        countryName: booking.customer?.country || 'India',
        nationality: p.document?.issueCountry || 'IN',
        contactNo: booking.contactPhone || p.contactNumber || booking.customer?.phone,
        email: booking.contactEmail || p.email,
        isLeadPax,
        fare: {
          currency: booking.currency || 'INR',
          baseFare: perPaxBase,
          tax: perPaxTax,
          otherCharges: fb ? roundMoney(Number(fb.OtherCharges || 0) / paxCount) : 0,
          yqTax: fb ? roundMoney(Number(fb.YQTax || 0) / paxCount) : 0,
          additionalTxnFeePub: fb
            ? roundMoney(Number(fb.AdditionalTxnFeePub || 0) / paxCount)
            : 0,
          additionalTxnFeeOfrd: fb
            ? roundMoney(Number(fb.AdditionalTxnFeeOfrd || 0) / paxCount)
            : 0,
        },
      };
    });
  }

  private async executeSingleLegTicketing(params: {
    traceId: string;
    resultIndex: string;
    isLcc: boolean;
    agentReferenceNo: string;
    passengers: any[];
    booking: any;
    leg?: 'OUTBOUND' | 'RETURN';
  }) {
    let providerData: any;
    let holdPnr: string | undefined;
    let holdBookingId: string | undefined;

    if (params.isLcc) {
      providerData = await this.tboClient.ticket(
        {
          traceId: params.traceId,
          resultIndex: params.resultIndex,
          internalBookingId: params.booking.id,
          bookingReference: params.booking.bookingReference,
          isLcc: true,
          agentReferenceNo: params.agentReferenceNo,
          passengers: params.passengers,
        },
        'redacted-logs',
      );
    } else {
      const bookResponse: any = await this.tboClient.book(
        {
          traceId: params.traceId,
          resultIndex: params.resultIndex,
          internalBookingId: params.booking.id,
          bookingReference: params.booking.bookingReference,
          isLcc: false,
          passengers: params.passengers,
        },
        'redacted-logs',
      );
      const bookRes = bookResponse?.Response?.Response || bookResponse?.Response;
      holdPnr = bookRes?.PNR;
      holdBookingId = bookRes?.BookingId?.toString();

      if (!holdPnr || !holdBookingId) {
        throw new Error(
          bookRes?.Error?.ErrorMessage ||
            bookResponse?.Response?.Error?.ErrorMessage ||
            'TBO Book failed to return hold PNR/BookingId for Non-LCC itinerary.',
        );
      }

      // Persist Non-LCC hold PNR/BookingId and BOOKED state immediately before calling Ticket
      await this.prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: params.booking.id },
          data:
            params.leg === 'RETURN'
              ? { tboReturnPnr: holdPnr, tboReturnBookingId: holdBookingId }
              : {
                  tboPnr: holdPnr,
                  tboBookingId: holdBookingId,
                  status: BookingStatus.BOOKED,
                },
        });
        if (params.leg !== 'RETURN' && (tx as any).bookingStatusHistory?.create) {
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: params.booking.id,
              fromStatus: BookingStatus.PAYMENT_CONFIRMED,
              toStatus: BookingStatus.BOOKED,
              reason: `Non-LCC hold PNR created (${holdPnr}); proceeding to Ticket issuance.`,
            },
          });
        }
      });

      providerData = await this.tboClient.ticket(
        {
          traceId: params.traceId,
          resultIndex: params.resultIndex,
          internalBookingId: params.booking.id,
          bookingReference: params.booking.bookingReference,
          isLcc: false,
          pnr: holdPnr,
          bookingId: holdBookingId,
          agentReferenceNo: params.agentReferenceNo,
          passengers: params.passengers,
        },
        'redacted-logs',
      );
    }

    const extracted = this.extractProviderTicketingResult(
      providerData,
      params.booking,
      holdPnr,
      holdBookingId,
    );
    return { providerData, extracted };
  }

  private async handlePreTicketingRejection(
    bookingId: string,
    paymentMethod: string,
    reason: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (paymentMethod === 'BUSINESS_WALLET') {
        const released = await this.walletService.releaseWalletReservation(tx, bookingId, reason);
        if (!released) {
          await (this.walletService as any)?.refundProviderWalletDirectDebit?.(
            tx,
            bookingId,
            reason,
          );
        }
      }
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.FAILED },
      });
      await tx.bookingStatusHistory.create({
        data: {
          bookingId,
          fromStatus: BookingStatus.PAYMENT_CONFIRMED,
          toStatus: BookingStatus.FAILED,
          reason,
        },
      });
    });
  }

  private async markPendingVerification(
    bookingId: string,
    fromStatus: BookingStatus,
    reason: string,
  ): Promise<boolean> {
    let queued = false;
    try {
      const job = await this.reconciliationService?.enqueueBookingReconciliation?.(bookingId);
      queued = Boolean(job);
    } catch (err: any) {
      this.logger.warn(
        `Unable to enqueue BullMQ reconciliation job for booking ${bookingId}: ${err?.message}`,
      );
      queued = false;
    }

    const reasonWithQueueTag = queued
      ? `[RECONCILIATION_QUEUED] ${reason}`.slice(0, 250)
      : reason.slice(0, 250);

    await this.prisma.$transaction(async (tx) => {
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.PENDING_VERIFICATION },
      });

      await tx.bookingStatusHistory.create({
        data: {
          bookingId,
          fromStatus,
          toStatus: BookingStatus.PENDING_VERIFICATION,
          reason: reasonWithQueueTag,
        },
      });
    });

    return queued;
  }

  /**
   * Strictly interpret TBO Ticket / GetBookingDetails responses per TBO official status codes:
   * - TicketStatus 1 = Successful (Issued)
   * - TicketStatus 5 = InProgress (NOT ticketed; must stay PENDING_VERIFICATION)
   * - TicketStatus 6 = TicketAlreadyCreated (verified only when real ticket numbers exist)
   * - Absent Error object or PNR alone NEVER proves ticket issuance.
   * - Every passenger must have a real, non-empty provider TicketNumber.
   */
  extractProviderTicketingResult(
    providerData: any,
    booking: any,
    fallbackPnr?: string,
    fallbackBookingId?: string,
  ): {
    pnr: string | null;
    tboBookingId: string | null;
    ticketNumbers: string[];
    providerTicketIds: string[];
    ticketStatus: number | null;
    isInProgress: boolean;
    isPartiallyTicketed: boolean;
    isConfirmedTicketed: boolean;
    isDefinitivelyFailed: boolean;
    errorMessage: string | null;
  } {
    const outer = providerData?.Response || providerData || {};
    const inner = outer?.Response || outer?.FlightItinerary || outer?.Results || outer;
    const itinerary = inner?.FlightItinerary || outer?.FlightItinerary || inner;

    const pnr = inner?.PNR || outer?.PNR || itinerary?.PNR || fallbackPnr || null;
    const tboBookingId =
      inner?.BookingId?.toString() ||
      outer?.BookingId?.toString() ||
      itinerary?.BookingId?.toString() ||
      fallbackBookingId ||
      null;

    const paxArray: any[] = Array.isArray(itinerary?.Passenger)
      ? itinerary.Passenger
      : Array.isArray(inner?.Passenger)
        ? inner.Passenger
        : [];
    const ticketNumbers = paxArray
      .map((p: any) => {
        const raw = p?.Ticket?.TicketNumber ?? p?.TicketNumber ?? null;
        return typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
      })
      .filter((t) => t.length > 0);
    const providerTicketIds = paxArray
      .map((p: any) =>
        p?.Ticket?.TicketId !== undefined && p?.Ticket?.TicketId !== null
          ? String(p.Ticket.TicketId).trim()
          : null,
      )
      .filter((t): t is string => Boolean(t));

    const errorObj = outer?.Error ?? inner?.Error ?? null;
    const hasErrorObject = errorObj !== null && typeof errorObj === 'object';
    const rawErrorCode = hasErrorObject ? errorObj.ErrorCode : undefined;
    const errorCode =
      rawErrorCode !== undefined && rawErrorCode !== null ? Number(rawErrorCode) : null;
    const errorMessage = errorObj?.ErrorMessage || null;

    const responseStatus = Number(outer?.ResponseStatus ?? inner?.ResponseStatus ?? 0);
    const rawTicketStatus =
      inner?.TicketStatus !== undefined && inner?.TicketStatus !== null
        ? Number(inner.TicketStatus)
        : itinerary?.TicketStatus !== undefined && itinerary?.TicketStatus !== null
          ? Number(itinerary.TicketStatus)
          : itinerary?.Status !== undefined && itinerary?.Status !== null
            ? Number(itinerary.Status)
            : null;

    const expectedPassengerCount = Math.max(
      1,
      Array.isArray(booking?.passengers) && booking.passengers.length > 0
        ? booking.passengers.length
        : paxArray.length || 1,
    );
    const hasAllPassengerTickets = ticketNumbers.length >= expectedPassengerCount;
    const isPartiallyTicketed =
      ticketNumbers.length > 0 && ticketNumbers.length < expectedPassengerCount;
    const isInProgress = rawTicketStatus === 5;
    const hasNoProviderError = errorCode === null || errorCode === 0;
    const hasConfirmedTicketStatus =
      rawTicketStatus === 1 || rawTicketStatus === 6;

    // Strict TBO confirmation:
    // 1. Must have a PNR
    // 2. ResponseStatus must be 1 (Success)
    // 3. ErrorCode (if present) must be 0
    // 4. TicketStatus must NOT be 5 (InProgress) and must confirm issuance (1 or 6, or omitted only when GetBookingDetails returns all verified passenger ticket numbers with ResponseStatus=1)
    // 5. Every passenger must have a real, non-empty provider TicketNumber
    const isConfirmedTicketed =
      Boolean(pnr) &&
      responseStatus === 1 &&
      hasNoProviderError &&
      !isInProgress &&
      hasAllPassengerTickets &&
      (hasConfirmedTicketStatus || rawTicketStatus === null);

    // Only treat as definitively failed if provider explicitly reports failure/cancellation and NO PNR exists
    const isDefinitivelyFailed =
      !pnr &&
      (responseStatus === 2 || responseStatus === 3 || responseStatus === 4) &&
      (errorCode !== null && errorCode > 0) &&
      Boolean(errorMessage) &&
      /cancel|failed|invalid|not found|expired/i.test(errorMessage);

    return {
      pnr,
      tboBookingId,
      ticketNumbers,
      providerTicketIds,
      ticketStatus: rawTicketStatus,
      isInProgress,
      isPartiallyTicketed,
      isConfirmedTicketed,
      isDefinitivelyFailed,
      errorMessage,
    };
  }

  private async finalizeTicketedBooking(
    booking: any,
    extracted: {
      pnr: string | null;
      tboBookingId: string | null;
      ticketNumbers: string[];
      providerTicketIds?: string[];
    },
    rawProviderData: any,
    paymentMethod?: string,
    returnExtracted?: {
      pnr: string | null;
      tboBookingId: string | null;
      ticketNumbers: string[];
      providerTicketIds?: string[];
    } | null,
  ) {
    const pnr = extracted.pnr!;
    const tboBookingId = extracted.tboBookingId || booking.tboBookingId || `TBO-${Date.now()}`;
    const returnPnr = returnExtracted?.pnr || null;
    const returnBookingId = returnExtracted?.tboBookingId || null;
    const appEnv = getAppEnvironmentConfig();
    const tboConfig = getTboConfig();
    const isDemoTicket = appEnv.isStaging || tboConfig.environment === 'STAGING';
    const persistedRawResponse =
      isDemoTicket && rawProviderData && typeof rawProviderData === 'object'
        ? {
            ...rawProviderData,
            _stagingDemoMeta: {
              isDemoTicket: true,
              environment: 'STAGING',
              notice: 'DEMO / NOT VALID FOR TRAVEL',
            },
          }
        : rawProviderData;

    await this.prisma.$transaction(async (tx) => {
      if ((tx as any).providerBooking?.upsert) {
        await tx.providerBooking.upsert({
          where: { bookingId: booking.id },
          update: {
            providerPnr: pnr,
            providerBookingId: tboBookingId,
            rawResponse: persistedRawResponse,
          },
          create: {
            bookingId: booking.id,
            providerName: 'TBO',
            providerPnr: pnr,
            providerBookingId: tboBookingId,
            rawResponse: persistedRawResponse,
          },
        });
      } else if ((tx as any).providerBooking?.create) {
        await tx.providerBooking.create({
          data: {
            bookingId: booking.id,
            providerName: 'TBO',
            providerPnr: pnr,
            providerBookingId: tboBookingId,
            rawResponse: persistedRawResponse,
          },
        });
      }

      const baseBrandingSnapshot =
        booking.brandingSnapshot?.accountType
          ? booking.brandingSnapshot
          : {
              ...this.eticketPdfService.buildBrandingSnapshot(booking),
              ...(booking.brandingSnapshot?._bookingMeta
                ? { _bookingMeta: booking.brandingSnapshot._bookingMeta }
                : {}),
            };
      const brandingSnapshot = isDemoTicket
        ? {
            ...baseBrandingSnapshot,
            isDemoTicket: true,
            environment: 'STAGING',
            demoNotice: 'DEMO / NOT VALID FOR TRAVEL',
          }
        : baseBrandingSnapshot;
      const originalItinerarySnapshot =
        booking.originalItinerarySnapshot ||
        (booking.segments || []).map((s: any) => ({
          tripIndicator: s.tripIndicator || 1,
          airlineCode: s.airlineCode,
          airlineName: s.airlineName,
          flightNumber: s.flightNumber,
          originAirport: s.originAirport,
          originTerminal: s.originTerminal || null,
          destinationAirport: s.destinationAirport,
          destinationTerminal: s.destinationTerminal || null,
          departureTime:
            s.departureTime instanceof Date ? s.departureTime.toISOString() : s.departureTime,
          arrivalTime: s.arrivalTime instanceof Date ? s.arrivalTime.toISOString() : s.arrivalTime,
          durationMinutes: s.durationMinutes,
          cabinClass: s.cabinClass || 'ECONOMY',
        }));

      await tx.booking.update({
        where: { id: booking.id },
        data: {
          tboPnr: pnr,
          tboBookingId,
          ...(returnPnr ? { tboReturnPnr: returnPnr } : {}),
          ...(returnBookingId ? { tboReturnBookingId: returnBookingId } : {}),
          status: BookingStatus.TICKETED,
          ticketIssuedAt: booking.ticketIssuedAt || new Date(),
          brandingSnapshot: brandingSnapshot as any,
          originalItinerarySnapshot: originalItinerarySnapshot as any,
        },
      });

      const existingTickets = Array.isArray(booking.tickets) ? booking.tickets : [];
      const existingObTickets = existingTickets.filter((t: any) => (t.tripIndicator || 1) === 1);
      const existingIbTickets = existingTickets.filter((t: any) => t.tripIndicator === 2);
      const passengers = Array.isArray(booking.passengers) ? booking.passengers : [];

      if (existingObTickets.length === 0) {
        if (passengers.length > 0 && extracted.ticketNumbers.length < passengers.length) {
          throw new Error(
            `Cannot finalize booking ${booking.bookingReference} as TICKETED: only ${extracted.ticketNumbers.length}/${passengers.length} verified outbound ticket numbers received.`,
          );
        }
        for (let i = 0; i < passengers.length; i++) {
          const p = passengers[i];
          const providerTicketNo = extracted.ticketNumbers[i]?.trim();
          if (!providerTicketNo) {
            throw new Error(
              `Missing verified outbound ticket number for passenger ${p.firstName} ${p.lastName}; refusing synthetic ticket generation.`,
            );
          }
          const providerTicketId = extracted.providerTicketIds?.[i] || null;
          await tx.ticket.create({
            data: {
              bookingId: booking.id,
              passengerId: p.id,
              tripIndicator: 1,
              ticketNumber: providerTicketNo,
              providerTicketId,
              status: 'ISSUED',
            },
          });
        }
      }

      if (returnPnr && existingIbTickets.length === 0) {
        const returnTicketNumbers = returnExtracted?.ticketNumbers || [];
        if (passengers.length > 0 && returnTicketNumbers.length < passengers.length) {
          throw new Error(
            `Cannot finalize split round-trip booking ${booking.bookingReference} as TICKETED: only ${returnTicketNumbers.length}/${passengers.length} verified return ticket numbers received.`,
          );
        }
        for (let i = 0; i < passengers.length; i++) {
          const p = passengers[i];
          const providerTicketNo = returnTicketNumbers[i]?.trim();
          if (!providerTicketNo) {
            throw new Error(
              `Missing verified return ticket number for passenger ${p.firstName} ${p.lastName}; refusing synthetic ticket generation.`,
            );
          }
          const providerTicketId = returnExtracted?.providerTicketIds?.[i] || null;
          await tx.ticket.create({
            data: {
              bookingId: booking.id,
              passengerId: p.id,
              tripIndicator: 2,
              ticketNumber: providerTicketNo,
              providerTicketId,
              status: 'ISSUED',
            },
          });
        }
      }

      await tx.bookingStatusHistory.create({
        data: {
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: BookingStatus.TICKETED,
          reason: `${isDemoTicket ? '[STAGING DEMO - NOT VALID FOR TRAVEL] ' : ''}${
            returnPnr
              ? `Round-trip tickets issued by provider (Outbound PNR: ${pnr}, Return PNR: ${returnPnr})`
              : `Tickets issued by provider with PNR: ${pnr}`
          }`,
        },
      });

      // Settle wallet reservation for B2B bookings, or directly debit TBO Provider Wallet for Super Admin direct bookings
      const ssrProviderCharges = Number(booking.priceBreakdown?.providerCharges || 0);
      const providerFare = roundMoney(
        Number(booking.totalProviderFare) + Number(booking.totalTax) + ssrProviderCharges,
      );
      const markup = roundMoney(Number(booking.totalMarkup));
      const sellingPrice = roundMoney(Number(booking.totalSellingPrice));
      const isB2bAccountBooking = Boolean(
        booking.businessAccountId && booking.businessAccount?.type !== 'INDIVIDUAL',
      );
      const usedWallet =
        paymentMethod === 'BUSINESS_WALLET' || Boolean(booking.walletReservation);
      let settledReservation: any = null;
      if (usedWallet) {
        settledReservation = await this.walletService.settleWalletReservation(
          tx,
          booking.id,
          providerFare,
          markup,
        );
      }
      if (
        !settledReservation &&
        !isB2bAccountBooking &&
        typeof (this.walletService as any)?.debitProviderWalletForDirectBooking === 'function'
      ) {
        await this.walletService.debitProviderWalletForDirectBooking(
          tx,
          booking.id,
          providerFare,
          sellingPrice,
          markup,
        );
      }
    });
  }

  private async loadFormattedBooking(bookingId: string, requestingUser?: any) {
    const updated = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        passengers: true,
        segments: { orderBy: { departureTime: 'asc' } },
        priceBreakdown: true,
        businessAccount: true,
        payments: true,
        walletReservation: true,
        tickets: true,
        ssrs: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
      },
    });
    return this.formatBookingSummaryWithProviderTx(updated!, requestingUser);
  }

  private async formatBookingSummaryWithProviderTx(booking: any, requestingUser?: any) {
    let providerWalletTx: { debit: any; refund: any } | null = null;
    if (
      booking &&
      (!booking.payments || booking.payments.length === 0) &&
      !booking.walletReservation &&
      (this.prisma as any).providerWalletTransaction?.findMany
    ) {
      const prefix = booking.id.slice(0, 8).toUpperCase();
      const txs = await this.prisma.providerWalletTransaction.findMany({
        where: {
          reference: { in: [`DEBIT-BOOK-${prefix}`, `REFUND-BOOK-${prefix}`] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (txs.length > 0) {
        providerWalletTx = {
          debit: txs.find((t: any) => t.type === 'BOOKING_DEBIT') || null,
          refund: txs.find((t: any) => t.type === 'BOOKING_REFUND') || null,
        };
      }
    }
    return this.formatBookingSummary(booking, requestingUser, providerWalletTx);
  }

  /**
   * Retrieve booking details by booking reference (enforces tenant isolation when authenticated)
   */
  async getBookingByReference(reference: string, requestingUser?: any) {
    const booking = await this.prisma.booking.findUnique({
      where: { bookingReference: reference },
      include: {
        passengers: true,
        segments: { orderBy: { departureTime: 'asc' } },
        priceBreakdown: true,
        customer: true,
        businessAccount: true,
        payments: true,
        tickets: true,
        ssrs: true,
        walletReservation: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
        cancellationRequests: { orderBy: { createdAt: 'desc' } },
        flightChangeRequests: { orderBy: { createdAt: 'desc' } },
        scheduleChanges: { orderBy: { detectedAt: 'desc' } },
        refunds: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with reference ${reference} not found.`);
    }

    if (requestingUser) {
      this.eticketPdfService.assertBookingAccess(booking, requestingUser);
    }

    return this.formatBookingSummaryWithProviderTx(booking, requestingUser);
  }

  /**
   * List bookings with optional businessAccount or customer filter
   */
  async getBookings(
    filter?: { businessAccountId?: string; customerId?: string; status?: string },
    requestingUser?: any,
  ) {
    const where: any = {};
    if (filter?.businessAccountId) {
      where.businessAccountId = filter.businessAccountId;
    }
    if (filter?.customerId) {
      where.customerId = filter.customerId;
    }
    if (filter?.status) {
      where.status = filter.status;
    }

    const bookings = await this.prisma.booking.findMany({
      where,
      include: {
        passengers: true,
        segments: { orderBy: { departureTime: 'asc' } },
        priceBreakdown: true,
        customer: true,
        payments: true,
        walletReservation: true,
        tickets: true,
        businessAccount: { select: { id: true, code: true, name: true, type: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return bookings.map((b) => this.formatBookingSummary(b, requestingUser));
  }

  /**
   * Cancel booking and safely release wallet reservation or credit refund
   */
  async cancelBooking(
    bookingIdOrRef: string,
    reason = 'Customer cancellation request',
    requestingUser?: any,
  ) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      bookingIdOrRef,
    );
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findFirst({
        where: isUuid
          ? { OR: [{ id: bookingIdOrRef }, { bookingReference: bookingIdOrRef }] }
          : { bookingReference: bookingIdOrRef },
        include: { walletReservation: true, businessAccount: true },
      });

      if (!booking) {
        throw new NotFoundException('Booking not found');
      }

      if (requestingUser) {
        this.eticketPdfService.assertBookingAccess(booking, requestingUser);
      }

      if (booking.status === BookingStatus.CANCELLED) {
        return this.formatBookingSummary(booking, requestingUser);
      }

      // Never allow direct DB cancellation of an already-ticketed booking without invoking TBO SendChangeRequest
      if (booking.status === BookingStatus.TICKETED) {
        throw new BadRequestException(
          'Ticketed bookings must be cancelled through the airline cancellation workflow (/post-booking/cancellations) so TBO and refunds are properly reconciled.',
        );
      }

      // Guard against cancelling a booking currently awaiting uncertain provider ticketing
      if (
        booking.status === BookingStatus.PENDING_VERIFICATION &&
        requestingUser?.role !== 'SUPER_ADMIN'
      ) {
        throw new BadRequestException(
          'This booking is awaiting airline ticketing verification and cannot be cancelled by the customer until reconciled.',
        );
      }

      // If pending reservation exists, release it back to available wallet atomically;
      // otherwise restore any direct provider wallet debit (e.g. Super Admin direct booking).
      if (booking.walletReservation && booking.walletReservation.status === 'PENDING') {
        await this.walletService.releaseWalletReservation(tx, booking.id, reason);
      } else if (
        booking.status === BookingStatus.PENDING_VERIFICATION ||
        booking.status === BookingStatus.PAYMENT_CONFIRMED
      ) {
        await (this.walletService as any)?.refundProviderWalletDirectDebit?.(
          tx,
          booking.id,
          reason,
        );
      }

      const updated = await tx.booking.update({
        where: { id: booking.id },
        data: { status: BookingStatus.CANCELLED },
        include: {
          passengers: true,
          segments: true,
          priceBreakdown: true,
          customer: true,
          businessAccount: true,
          payments: true,
          walletReservation: true,
          tickets: true,
        },
      });

      await tx.bookingStatusHistory.create({
        data: {
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: BookingStatus.CANCELLED,
          reason,
          changedByUserId: requestingUser?.id || null,
        },
      });

      this.logger.log(`Cancelled booking ${booking.bookingReference} (Reason: ${reason})`);
      return this.formatBookingSummary(updated, requestingUser);
    });
  }

  /**
   * Reconcile booking with TBO provider (used by Super Admin & BullMQ Pending Booking Worker).
   * Safely updates booking, tickets, wallet settlement, and audit history ONLY on verified provider status.
   */
  async reconcileBooking(bookingIdOrRef: string, actorUserId?: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      bookingIdOrRef,
    );
    const booking = await this.prisma.booking.findFirst({
      where: isUuid
        ? { OR: [{ id: bookingIdOrRef }, { bookingReference: bookingIdOrRef }] }
        : { bookingReference: bookingIdOrRef },
      include: {
        passengers: true,
        segments: { orderBy: { departureTime: 'asc' } },
        priceBreakdown: true,
        customer: true,
        businessAccount: true,
        payments: true,
        walletReservation: true,
        tickets: true,
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const needsReturnLeg = Boolean(booking.tboReturnResultIndex);
    if (
      booking.status === BookingStatus.TICKETED &&
      booking.tboPnr &&
      booking.tickets.length > 0 &&
      (!needsReturnLeg || Boolean(booking.tboReturnPnr))
    ) {
      return {
        ...this.formatBookingSummary(booking, { role: 'SUPER_ADMIN' }),
        reconciliationOutcome: 'ALREADY_TICKETED',
      };
    }

    // Do not call live provider for dev-mock traces (development fallback mode only)
    const devMockAllowed =
      process.env.NODE_ENV === 'development' && process.env.TBO_DEV_MOCK_FALLBACK === 'true';
    if (booking.tboTraceId.startsWith('dev-mock-') && devMockAllowed) {
      return {
        ...this.formatBookingSummary(booking, { role: 'SUPER_ADMIN' }),
        reconciliationOutcome: 'STAGING_DEV_MOCK_SKIPPED',
      };
    }

    const startTime = Date.now();
    try {
      let obDetails: any = null;
      let extracted: ReturnType<BookingsService['extractProviderTicketingResult']>;

      if (booking.tboPnr && needsReturnLeg && booking.tickets.some((t: any) => (t.tripIndicator || 1) === 1)) {
        const obTktNums = booking.tickets
          .filter((t: any) => (t.tripIndicator || 1) === 1)
          .map((t: any) => t.ticketNumber)
          .filter(Boolean);
        extracted = {
          pnr: booking.tboPnr,
          tboBookingId: booking.tboBookingId || null,
          ticketNumbers: obTktNums,
          providerTicketIds: [],
          ticketStatus: 1,
          isInProgress: false,
          isPartiallyTicketed: obTktNums.length < Math.max(1, (booking.passengers || []).length),
          isConfirmedTicketed: obTktNums.length >= Math.max(1, (booking.passengers || []).length),
          isDefinitivelyFailed: false,
          errorMessage: null,
        };
      } else {
        obDetails = await this.tboClient.getBookingDetails({
          traceId: booking.tboTraceId,
          pnr: booking.tboPnr || undefined,
          bookingId: booking.tboBookingId || undefined,
        });
        const durationMs = Date.now() - startTime;

        await this.recordProviderLogSafe({
          bookingId: booking.id,
          operation: 'RECONCILE_GET_BOOKING_DETAILS',
          endpoint: 'GetBookingDetails',
          statusCode: 200,
          durationMs,
          requestPayloadMasked: {
            traceId: booking.tboTraceId,
            pnr: booking.tboPnr || null,
            bookingId: booking.tboBookingId || null,
          },
          responsePayloadMasked: {
            responseStatus: obDetails?.Response?.ResponseStatus ?? null,
            errorCode: obDetails?.Response?.Error?.ErrorCode ?? null,
            hasPnr: Boolean(obDetails?.Response?.PNR || obDetails?.Response?.FlightItinerary?.PNR),
          },
        });

        extracted = this.extractProviderTicketingResult(obDetails, booking);
      }

      if (extracted.pnr && extracted.isConfirmedTicketed) {
        if (!needsReturnLeg) {
          await this.finalizeTicketedBooking(
            booking,
            extracted,
            obDetails,
            booking.walletReservation ? 'BUSINESS_WALLET' : 'ONLINE_GATEWAY',
          );

          const refreshed = await this.loadFormattedBooking(booking.id, { role: 'SUPER_ADMIN' });
          return {
            ...refreshed,
            reconciliationOutcome: 'CONFIRMED_TICKETED',
          };
        }

        // Persist confirmed outbound PNR while verifying return leg
        if (!booking.tboPnr) {
          await this.prisma.booking.update({
            where: { id: booking.id },
            data: {
              tboPnr: extracted.pnr,
              tboBookingId: extracted.tboBookingId || undefined,
            },
          });
        }

        if (booking.tboReturnPnr || booking.tboReturnBookingId) {
          const ibStart = Date.now();
          const ibDetails = await this.tboClient.getBookingDetails({
            traceId: booking.tboTraceId,
            pnr: booking.tboReturnPnr || undefined,
            bookingId: booking.tboReturnBookingId || undefined,
          });
          await this.recordProviderLogSafe({
            bookingId: booking.id,
            operation: 'RECONCILE_RETURN_GET_BOOKING_DETAILS',
            endpoint: 'GetBookingDetails',
            statusCode: 200,
            durationMs: Date.now() - ibStart,
            requestPayloadMasked: {
              traceId: booking.tboTraceId,
              pnr: booking.tboReturnPnr || null,
              bookingId: booking.tboReturnBookingId || null,
            },
            responsePayloadMasked: {
              responseStatus: ibDetails?.Response?.ResponseStatus ?? null,
              errorCode: ibDetails?.Response?.Error?.ErrorCode ?? null,
              hasPnr: Boolean(ibDetails?.Response?.PNR || ibDetails?.Response?.FlightItinerary?.PNR),
            },
          });

          const ibExtracted = this.extractProviderTicketingResult(
            ibDetails,
            booking,
            booking.tboReturnPnr || undefined,
            booking.tboReturnBookingId || undefined,
          );

          if (ibExtracted.pnr && ibExtracted.isConfirmedTicketed) {
            await this.finalizeTicketedBooking(
              booking,
              extracted,
              { outbound: obDetails, return: ibDetails },
              booking.walletReservation ? 'BUSINESS_WALLET' : 'ONLINE_GATEWAY',
              ibExtracted,
            );

            const refreshed = await this.loadFormattedBooking(booking.id, { role: 'SUPER_ADMIN' });
            return {
              ...refreshed,
              reconciliationOutcome: 'CONFIRMED_TICKETED',
            };
          }
        }

        return {
          ...this.formatBookingSummary(booking, { role: 'SUPER_ADMIN' }),
          reconciliationOutcome: 'STILL_PENDING',
        };
      }

      if (extracted.isDefinitivelyFailed && !booking.tboPnr) {
        await this.prisma.$transaction(async (tx) => {
          let releasedReservation: any = null;
          if (booking.walletReservation && booking.walletReservation.status === 'PENDING') {
            releasedReservation = await this.walletService.releaseWalletReservation(
              tx,
              booking.id,
              `Provider reconciliation confirmed failure: ${extracted.errorMessage}`,
            );
          }

          if (
            !releasedReservation &&
            typeof (this.walletService as any)?.refundProviderWalletDirectDebit === 'function'
          ) {
            await this.walletService.refundProviderWalletDirectDebit(
              tx,
              booking.id,
              `Provider reconciliation confirmed failure: ${extracted.errorMessage}`,
            );
          }

          await tx.booking.update({
            where: { id: booking.id },
            data: { status: BookingStatus.FAILED },
          });

          await tx.bookingStatusHistory.create({
            data: {
              bookingId: booking.id,
              fromStatus: booking.status,
              toStatus: BookingStatus.FAILED,
              reason: `Reconciliation confirmed provider failure: ${extracted.errorMessage || 'Booking failed'}`,
              changedByUserId: actorUserId || null,
            },
          });
        });

        const refreshed = await this.loadFormattedBooking(booking.id, { role: 'SUPER_ADMIN' });
        return {
          ...refreshed,
          reconciliationOutcome: 'CONFIRMED_FAILED',
        };
      }

      // Rotate updatedAt on STILL_PENDING so stuck records do not starve the 25-row reconciliation sweep
      if ((this.prisma as any).booking?.update) {
        await this.prisma.booking
          .update({
            where: { id: booking.id },
            data: { updatedAt: new Date() },
          })
          .catch(() => undefined);
      }

      return {
        ...(await this.formatBookingSummaryWithProviderTx(booking, { role: 'SUPER_ADMIN' })),
        reconciliationOutcome: 'STILL_PENDING',
      };
    } catch (e: any) {
      const durationMs = Date.now() - startTime;
      this.logger.warn(`Provider reconciliation check returned error: ${e.message}`);
      await this.recordProviderLogSafe({
        bookingId: booking.id,
        operation: 'RECONCILE_GET_BOOKING_DETAILS',
        endpoint: 'GetBookingDetails',
        statusCode: e?.response?.status || 500,
        durationMs,
        requestPayloadMasked: {
          traceId: booking.tboTraceId,
          pnr: booking.tboPnr || null,
        },
        responsePayloadMasked: { error: e?.message || 'Unknown provider error' },
      });
      if ((this.prisma as any).booking?.update) {
        await this.prisma.booking
          .update({
            where: { id: booking.id },
            data: { updatedAt: new Date() },
          })
          .catch(() => undefined);
      }
      return {
        ...(await this.formatBookingSummaryWithProviderTx(booking, { role: 'SUPER_ADMIN' })),
        reconciliationOutcome: 'PROVIDER_ERROR',
      };
    }
  }

  private async recordProviderLogSafe(data: {
    bookingId?: string;
    operation: string;
    endpoint: string;
    statusCode?: number;
    durationMs?: number;
    requestPayloadMasked?: any;
    responsePayloadMasked?: any;
  }) {
    if (!(this.prisma as any).bookingProviderLog?.create) return;
    try {
      await this.prisma.bookingProviderLog.create({ data });
    } catch {
      // non-fatal logging guard
    }
  }

  /**
   * Format booking summary cleanly separating customer-facing invoice amounts from internal provider cost/markup.
   * Internal providerBaseFare and platformMarkup are ONLY included for SUPER_ADMIN callers.
   */
  /**
   * Compute authoritative provider ticketing eligibility for the given booking.
   * Mirrors the security guards inside confirmAndIssueBooking() so the checkout UI
   * can disable submission upfront without relying on frontend environment variables.
   */
  private computeTicketingEligibility(booking: any): {
    enabled: boolean;
    mode: 'LIVE' | 'STAGING_DEMO' | 'DISABLED';
    reason: string | null;
  } {
    const appEnv = getAppEnvironmentConfig();
    const tboConfig = getTboConfig();

    if (appEnv.isStaging && tboConfig.liveTicketingEnabled) {
      return {
        enabled: false,
        mode: 'DISABLED',
        reason:
          'TBO_LIVE_TICKETING_ENABLED must remain false in STAGING. Use TBO_STAGING_DEMO_TICKETING_ENABLED=true.',
      };
    }

    if (!canExecuteTicketing(tboConfig)) {
      return {
        enabled: false,
        mode: 'DISABLED',
        reason: `Provider ticketing is currently disabled in ${appEnv.appEnvironment} / ${tboConfig.environment} mode. No wallet funds were reserved or debited.`,
      };
    }

    const isStagingDemo = appEnv.isStaging || isStagingDemoTicketing(tboConfig);
    if (isStagingDemo) {
      const account = booking?.businessAccount;
      if (account && account.type !== 'INDIVIDUAL') {
        if (
          !tboConfig.demoBusinessAccountCode ||
          account.code !== tboConfig.demoBusinessAccountCode
        ) {
          return {
            enabled: false,
            mode: 'DISABLED',
            reason:
              'Staging demo ticketing is restricted to the designated TBO_DEMO_BUSINESS_ACCOUNT_CODE test account. Real agency/corporate wallets are blocked in STAGING.',
          };
        }
      }
      return {
        enabled: true,
        mode: 'STAGING_DEMO',
        reason: null,
      };
    }

    return {
      enabled: true,
      mode: 'LIVE',
      reason: null,
    };
  }

  private formatBookingSummary(
    booking: any,
    requestingUser?: any,
    providerWalletTx?: { debit: any; refund: any } | null,
  ) {
    const isSuperAdmin = requestingUser?.role === 'SUPER_ADMIN';

    const totalSellingPrice = roundMoney(
      Number(booking.priceBreakdown?.totalSellingPrice ?? booking.totalSellingPrice ?? 0),
    );
    const taxes = roundMoney(Number(booking.priceBreakdown?.taxes ?? booking.totalTax ?? 0));
    const providerCharges = roundMoney(Number(booking.priceBreakdown?.providerCharges ?? 0));
    const totalTaxesAndFees = roundMoney(taxes + providerCharges);
    const customerBaseFare = Math.max(0, roundMoney(totalSellingPrice - totalTaxesAndFees));

    const providerBaseFare = roundMoney(
      Number(booking.priceBreakdown?.providerBaseFare ?? booking.totalProviderFare ?? 0),
    );
    const platformMarkup = roundMoney(
      Number(booking.priceBreakdown?.platformMarkup ?? booking.totalMarkup ?? 0),
    );

    const passengersList = Array.isArray(booking.passengers) ? booking.passengers : [];
    const issuedTickets = Array.isArray(booking.tickets)
      ? booking.tickets.filter(
          (t: any) => t.status === 'ISSUED' && typeof t.ticketNumber === 'string' && t.ticketNumber.trim().length > 0,
        )
      : [];
    const expectedPaxCount = passengersList.length;
    const obIssuedTickets = issuedTickets.filter((t: any) => (t.tripIndicator || 1) === 1);
    const ibIssuedTickets = issuedTickets.filter((t: any) => t.tripIndicator === 2);
    const hasIssuedTickets =
      expectedPaxCount > 0
        ? obIssuedTickets.length >= expectedPaxCount &&
          (!booking.tboReturnResultIndex || ibIssuedTickets.length >= expectedPaxCount)
        : issuedTickets.length > 0;

    // Separate payment status from ticket issuance status (including ProviderWallet direct debits/refunds)
    const latestPayment = booking.payments?.[0] || null;
    const walletRes = booking.walletReservation || null;
    const directDebit = providerWalletTx?.debit || null;
    const directRefund = providerWalletTx?.refund || null;

    let paymentStatus: string = 'PENDING';
    if (
      latestPayment?.status === 'SUCCESS' ||
      walletRes?.status === 'SETTLED' ||
      (directDebit && !directRefund)
    ) {
      paymentStatus = 'SETTLED';
    } else if (directRefund || latestPayment?.status === 'REFUNDED') {
      paymentStatus = 'REFUNDED';
    } else if (walletRes?.status === 'PENDING') {
      paymentStatus = 'RESERVED';
    } else if (walletRes?.status === 'RELEASED') {
      paymentStatus = 'RELEASED';
    } else if (latestPayment?.status === 'FAILED') {
      paymentStatus = 'FAILED';
    }

    let ticketStatus: string = 'NOT_ISSUED';
    if (booking.status === BookingStatus.TICKETED && hasIssuedTickets) {
      ticketStatus = 'ISSUED';
    } else if (booking.status === BookingStatus.PENDING_VERIFICATION) {
      ticketStatus = 'PENDING_VERIFICATION';
    } else if (booking.status === BookingStatus.BOOKED) {
      ticketStatus = 'BOOKED';
    } else if (booking.status === BookingStatus.CANCELLED) {
      ticketStatus = 'CANCELLED';
    } else if (booking.status === BookingStatus.FAILED) {
      ticketStatus = 'FAILED';
    }

    const reconciliationQueued =
      booking.status === BookingStatus.PENDING_VERIFICATION &&
      Array.isArray(booking.statusHistory) &&
      booking.statusHistory.some(
        (h: any) =>
          h.toStatus === BookingStatus.PENDING_VERIFICATION &&
          typeof h.reason === 'string' &&
          h.reason.includes('[RECONCILIATION_QUEUED]'),
      );

    const priceBreakdownPayload: Record<string, any> = {
      customerBaseFare,
      taxes,
      providerCharges,
      totalTaxesAndFees,
      totalSellingPrice,
      currency: booking.priceBreakdown?.currency || booking.currency || 'INR',
    };

    if (isSuperAdmin) {
      priceBreakdownPayload.providerBaseFare = providerBaseFare;
      priceBreakdownPayload.platformMarkup = platformMarkup;
      priceBreakdownPayload.providerTotalFare = roundMoney(providerBaseFare + totalTaxesAndFees);
    }

    const isDemoTicket = Boolean(
      booking.brandingSnapshot?.isDemoTicket ||
        booking.providerBooking?.rawResponse?._stagingDemoMeta?.isDemoTicket,
    );

    return {
      id: booking.id,
      bookingReference: booking.bookingReference,
      status: booking.status,
      paymentStatus,
      ticketStatus,
      ticketingEligibility: this.computeTicketingEligibility(booking),
      reconciliationQueued,
      isDemoTicket,
      ticketEnvironment: isDemoTicket ? 'STAGING' : 'PRODUCTION',
      demoNotice: isDemoTicket ? 'DEMO / NOT VALID FOR TRAVEL' : null,
      isLcc: booking.isLcc,
      origin: booking.origin,
      destination: booking.destination,
      departureDate: booking.departureDate,
      returnDate: booking.returnDate,
      totalSellingPrice,
      currency: booking.currency,
      businessAccount: booking.businessAccount
        ? {
            id: booking.businessAccount.id,
            name: booking.businessAccount.name,
            code: booking.businessAccount.code,
            type: booking.businessAccount.type,
          }
        : null,
      tboPnr: booking.tboPnr || null,
      tboBookingId: booking.tboBookingId || null,
      tboReturnPnr: booking.tboReturnPnr || null,
      tboReturnBookingId: booking.tboReturnBookingId || null,
      returnIsLcc: booking.returnIsLcc ?? null,
      ...(isSuperAdmin
        ? {
            tboResultIndex: booking.tboResultIndex || null,
            tboReturnResultIndex: booking.tboReturnResultIndex || null,
          }
        : {}),
      contactEmail: booking.contactEmail || booking.passengers?.[0]?.email || null,
      contactPhone: booking.contactPhone || booking.passengers?.[0]?.contactNumber || null,
      ticketIssuedAt: booking.ticketIssuedAt ? booking.ticketIssuedAt.toISOString() : null,
      hasIssuedTickets,
      passengers: (booking.passengers || []).map((p: any) => ({
        id: p.id,
        type: p.type,
        title: p.title,
        firstName: p.firstName,
        lastName: p.lastName,
        gender: p.gender,
        dateOfBirth: p.dateOfBirth.toISOString().split('T')[0],
      })),
      segments: (booking.segments || []).map((s: any) => ({
        tripIndicator: s.tripIndicator || 1,
        airlineCode: s.airlineCode,
        airlineName: s.airlineName,
        flightNumber: s.flightNumber,
        craft: s.craft,
        originAirport: s.originAirport,
        originTerminal: s.originTerminal || null,
        destinationAirport: s.destinationAirport,
        destinationTerminal: s.destinationTerminal || null,
        departureTime: s.departureTime.toISOString(),
        arrivalTime: s.arrivalTime.toISOString(),
        durationMinutes: s.durationMinutes,
        cabinClass: s.cabinClass || 'ECONOMY',
        baggageAllowance: s.baggageAllowance || null,
        cabinBaggage: s.cabinBaggage || null,
      })),
      priceBreakdown: booking.priceBreakdown ? priceBreakdownPayload : null,
      invoiceSummary: {
        taxableAmount: customerBaseFare,
        taxesAndFees: totalTaxesAndFees,
        grandTotal: totalSellingPrice,
        currency: booking.currency || 'INR',
      },
      payment: latestPayment
        ? {
            status: latestPayment.status,
            orderId: latestPayment.gatewayOrderId,
            paymentId: latestPayment.gatewayPaymentId,
            amount: Number(latestPayment.amount),
            currency: latestPayment.currency,
            method: latestPayment.paymentMethod,
          }
        : walletRes
          ? {
              status: walletRes.status,
              orderId: `WLT-${walletRes.id.slice(0, 8).toUpperCase()}`,
              paymentId: null,
              amount: Number(walletRes.amount),
              currency: booking.currency || 'INR',
              method: 'BUSINESS_WALLET',
            }
          : directDebit
            ? {
                status: directRefund ? 'REFUNDED' : 'SETTLED',
                orderId: directDebit.reference,
                paymentId: directRefund?.reference || null,
                amount: Number(directDebit.amount),
                currency: booking.currency || 'INR',
                method: 'PROVIDER_WALLET',
              }
            : null,
      tickets: (booking.tickets || []).map((t: any) => ({
        ticketNumber: t.ticketNumber,
        passengerId: t.passengerId,
        tripIndicator: t.tripIndicator || 1,
        status: t.status,
        issueDate: t.issueDate.toISOString(),
      })),
      ssrs: (booking.ssrs || []).map((s: any) => ({
        id: s.id,
        passengerId: s.passengerId,
        ssrType: s.ssrType,
        code: s.code,
        description: s.description,
        amount: roundMoney(Number(s.amount || 0)),
      })),
      gstDetails: (booking.brandingSnapshot as any)?._bookingMeta?.gstDetails || null,
      statusHistory: (booking.statusHistory || []).map((h: any) => ({
        fromStatus: h.fromStatus,
        toStatus: h.toStatus,
        reason: h.reason,
        createdAt: h.createdAt.toISOString(),
      })),
      originalItinerarySnapshot: booking.originalItinerarySnapshot || null,
      cancellationRequests: (booking.cancellationRequests || []).map((c: any) => ({
        id: c.id,
        reference: c.reference,
        cancellationType: c.cancellationType,
        isPartial: Boolean(c.isPartial),
        passengerIds: c.passengerIds || [],
        status: c.status,
        originalSellingPrice: roundMoney(Number(c.originalSellingPrice || 0)),
        estimatedAirlinePenalty: roundMoney(Number(c.estimatedAirlinePenalty || 0)),
        estimatedRefundAmount: roundMoney(Number(c.estimatedRefundAmount || 0)),
        confirmedAirlinePenalty:
          c.confirmedAirlinePenalty !== null && c.confirmedAirlinePenalty !== undefined
            ? roundMoney(Number(c.confirmedAirlinePenalty))
            : null,
        confirmedCustomerRefund:
          c.confirmedCustomerRefund !== null && c.confirmedCustomerRefund !== undefined
            ? roundMoney(Number(c.confirmedCustomerRefund))
            : null,
        currency: c.currency || 'INR',
        providerRemarks: c.providerRemarks || null,
        reason: c.reason || null,
        confirmedAt: c.confirmedAt ? c.confirmedAt.toISOString() : null,
        createdAt: c.createdAt.toISOString(),
        ...(isSuperAdmin
          ? {
              tboChangeRequestId: c.tboChangeRequestId || null,
              tboCreditNoteNo: c.tboCreditNoteNo || null,
              confirmedProviderRefund:
                c.confirmedProviderRefund !== null && c.confirmedProviderRefund !== undefined
                  ? roundMoney(Number(c.confirmedProviderRefund))
                  : null,
            }
          : {}),
      })),
      flightChangeRequests: (booking.flightChangeRequests || []).map((fc: any) => ({
        id: fc.id,
        reference: fc.reference,
        changeScope: fc.changeScope,
        status: fc.status,
        originalItinerary: fc.originalItinerary,
        requestedItinerary: fc.requestedItinerary,
        quoteExpiresAt: fc.quoteExpiresAt ? fc.quoteExpiresAt.toISOString() : null,
        originalSellingPrice: roundMoney(Number(fc.originalSellingPrice || 0)),
        newSellingPrice: roundMoney(Number(fc.newSellingPrice || 0)),
        airlineChangePenalty: roundMoney(Number(fc.airlineChangePenalty || 0)),
        additionalTaxes: roundMoney(Number(fc.additionalTaxes || 0)),
        fareDifference: roundMoney(Number(fc.fareDifference || 0)),
        amountPayable: roundMoney(Number(fc.amountPayable || 0)),
        refundDue: roundMoney(Number(fc.refundDue || 0)),
        currency: fc.currency || 'INR',
        newTboPnr: fc.newTboPnr || null,
        requiresAdminAssistance: Boolean(fc.requiresAdminAssistance),
        providerRemarks: fc.providerRemarks || null,
        reason: fc.reason || null,
        completedAt: fc.completedAt ? fc.completedAt.toISOString() : null,
        createdAt: fc.createdAt.toISOString(),
        ...(isSuperAdmin
          ? {
              internalNewProviderFare:
                fc.internalNewProviderFare !== null && fc.internalNewProviderFare !== undefined
                  ? roundMoney(Number(fc.internalNewProviderFare))
                  : null,
              internalNewMarkup:
                fc.internalNewMarkup !== null && fc.internalNewMarkup !== undefined
                  ? roundMoney(Number(fc.internalNewMarkup))
                  : null,
              tboChangeRequestId: fc.tboChangeRequestId || null,
            }
          : {}),
      })),
      scheduleChanges: (booking.scheduleChanges || []).map((sc: any) => ({
        id: sc.id,
        reference: sc.reference,
        changeType: sc.changeType,
        originalItinerary: sc.originalItinerary,
        updatedItinerary: sc.updatedItinerary,
        involuntaryWaiverEligible: Boolean(sc.involuntaryWaiverEligible),
        notificationStatus: sc.notificationStatus,
        customerDecision: sc.customerDecision,
        customerDecisionAt: sc.customerDecisionAt ? sc.customerDecisionAt.toISOString() : null,
        customerDecisionNotes: sc.customerDecisionNotes || null,
        adminStatus: sc.adminStatus,
        verifiedProviderOutcome: Boolean(sc.verifiedProviderOutcome),
        detectedAt: sc.detectedAt.toISOString(),
      })),
      refunds: (booking.refunds || []).map((r: any) => ({
        id: r.id,
        reference: r.reference || `RFD-${r.id.slice(0, 8).toUpperCase()}`,
        cancellationRequestId: r.cancellationRequestId || null,
        flightChangeRequestId: r.flightChangeRequestId || null,
        destination: r.destination || 'PAYMENT_GATEWAY',
        amount: roundMoney(Number(r.amount || 0)),
        airlinePenalty:
          r.airlinePenalty !== null && r.airlinePenalty !== undefined
            ? roundMoney(Number(r.airlinePenalty))
            : null,
        platformFee:
          r.platformFee !== null && r.platformFee !== undefined
            ? roundMoney(Number(r.platformFee))
            : null,
        currency: r.currency || 'INR',
        status: r.status,
        reason: r.reason || null,
        gatewayRefundId: r.gatewayRefundId || null,
        processedAt: r.processedAt ? r.processedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
        ...(isSuperAdmin
          ? {
              providerRefundAmount:
                r.providerRefundAmount !== null && r.providerRefundAmount !== undefined
                  ? roundMoney(Number(r.providerRefundAmount))
                  : null,
              ledgerTransactionRef: r.ledgerTransactionRef || null,
            }
          : {}),
      })),
      createdAt: booking.createdAt.toISOString(),
    };
  }
}

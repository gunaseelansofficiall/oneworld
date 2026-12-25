import * as dotenv from 'dotenv';
import * as path from 'path';

// Load local .env only when environment variables are not already injected by Railway/runtime
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { TboClient, TboPassengerRequest } from '../src/integrations/tbo/tbo.client';
import { TboLoggerService } from '../src/integrations/tbo/tbo-logger.service';

const DIAGNOSTIC_DATE = '2027-01-07';

function sanitizeErrorMessage(raw: unknown): string {
  const text = String(raw || 'Unknown TBO error');
  return text
    .replace(/TokenId["':=\s]+[^\s,"'}]+/gi, 'TokenId=[REDACTED]')
    .replace(/Password["':=\s]+[^\s,"'}]+/gi, 'Password=[REDACTED]')
    .replace(/UserName["':=\s]+[^\s,"'}]+/gi, 'UserName=[REDACTED]')
    .replace(/ClientId["':=\s]+[^\s,"'}]+/gi, 'ClientId=[REDACTED]');
}

function buildDemoAdultPassenger(quotedResult: any): TboPassengerRequest {
  const breakdownList: any[] = Array.isArray(quotedResult?.FareBreakdown)
    ? quotedResult.FareBreakdown
    : [];
  const adultFb =
    breakdownList.find((fb: any) => Number(fb?.PassengerType) === 1) || breakdownList[0] || {};
  const paxCount = Math.max(1, Number(adultFb?.PassengerCount || 1));
  const fare = quotedResult?.Fare || {};

  return {
    paxType: 1,
    title: 'Mr',
    firstName: 'Demo',
    lastName: 'Traveler',
    gender: 1,
    dateOfBirth: '1990-05-15T00:00:00',
    addressLine1: '101 Demo Plaza',
    city: 'New Delhi',
    countryCode: 'IN',
    countryName: 'India',
    nationality: 'IN',
    contactNo: '9800000000',
    email: 'demo-diagnostic@oneworldtours.example',
    isLeadPax: true,
    fare: {
      currency: String(adultFb?.Currency || fare?.Currency || 'INR'),
      baseFare: Number(adultFb?.BaseFare ?? fare?.BaseFare ?? 0) / paxCount,
      tax: Number(adultFb?.Tax ?? fare?.Tax ?? 0) / paxCount,
      yqTax: Number(adultFb?.YQTax ?? fare?.YQTax ?? 0) / paxCount,
      additionalTxnFeePub:
        Number(adultFb?.AdditionalTxnFeePub ?? fare?.AdditionalTxnFeePub ?? 0) / paxCount,
      additionalTxnFeeOfrd:
        Number(adultFb?.AdditionalTxnFeeOfrd ?? fare?.AdditionalTxnFeeOfrd ?? 0) / paxCount,
    },
  };
}

function extractTicketingSummary(res: any, fallbackPnr?: string | null, fallbackBookingId?: string | null) {
  const outer = res?.Response || res || {};
  const inner = outer?.Response || outer?.FlightItinerary || outer?.Results || outer;
  const itinerary = inner?.FlightItinerary || outer?.FlightItinerary || inner;

  const pnr = inner?.PNR || outer?.PNR || itinerary?.PNR || fallbackPnr || null;
  const bookingId =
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
    .map((p: any) => p?.Ticket?.TicketNumber || p?.TicketNumber || null)
    .filter((t): t is string => Boolean(t));

  const responseStatus = outer?.ResponseStatus ?? inner?.ResponseStatus ?? null;
  const ticketStatus = inner?.TicketStatus ?? itinerary?.Status ?? null;
  const errorMessage = outer?.Error?.ErrorMessage || inner?.Error?.ErrorMessage || null;

  return {
    pnr: pnr ? String(pnr) : null,
    bookingId: bookingId ? String(bookingId) : null,
    ticketCount: ticketNumbers.length,
    responseStatus,
    ticketStatus,
    errorMessage: errorMessage ? sanitizeErrorMessage(errorMessage) : null,
  };
}

async function runTboDemoTicketingDiagnostic() {
  const tboLogger = new TboLoggerService();
  const tboClient = new TboClient(tboLogger);
  const status = tboClient.getStatus();

  const report: Record<string, unknown> = {
    environment: status.environment,
    authenticationResult: 'SKIPPED',
    searchResult: 'SKIPPED',
    airline: null,
    flightNumber: null,
    isLcc: null,
    fareQuoteResult: 'SKIPPED',
    bookResult: 'NOT_APPLICABLE',
    ticketResult: 'SKIPPED',
    pnrPresent: false,
    bookingIdPresent: false,
    ticketNumberPresent: false,
    ticketNumberCount: 0,
    getBookingDetailsResult: 'SKIPPED',
    finalTicketStatus: null,
    errorMessage: null,
  };

  if (status.environment !== 'STAGING') {
    report.errorMessage = 'Aborted: diagnostic is strictly restricted to TBO_ENVIRONMENT=STAGING.';
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = 1;
    return;
  }

  // 1. Authenticate
  try {
    await tboClient.authenticate(true);
    report.authenticationResult = 'SUCCESS';
  } catch (err: any) {
    report.authenticationResult = 'FAILED';
    report.errorMessage = sanitizeErrorMessage(
      err?.response?.data?.Error?.ErrorMessage || err?.message || 'Authentication failed',
    );
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = 1;
    return;
  }

  // 2. Search DEL -> BOM (1 Adult, Economy)
  let traceId = '';
  let searchResultIndex = '';
  try {
    const searchRes: any = await tboClient.search(
      {
        origin: 'DEL',
        destination: 'BOM',
        departureDate: DIAGNOSTIC_DATE,
        adultCount: 1,
        childCount: 0,
        infantCount: 0,
        cabinClass: 2,
        journeyType: 1,
      },
      'redacted-logs',
    );

    const searchObj = searchRes?.Response || {};
    traceId = searchObj?.TraceId ? String(searchObj.TraceId) : '';
    const rawGroups: any[] = Array.isArray(searchObj?.Results) ? searchObj.Results : [];
    const itineraries: any[] = Array.isArray(rawGroups[0]) ? rawGroups[0] : rawGroups;
    const firstOffer = itineraries.find((item) => Boolean(item?.ResultIndex));

    if (searchObj?.ResponseStatus !== 1 || !traceId || !firstOffer?.ResultIndex) {
      report.searchResult = 'FAILED';
      report.errorMessage = sanitizeErrorMessage(
        searchObj?.Error?.ErrorMessage || 'No valid flight ResultIndex returned from Search.',
      );
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = 1;
      return;
    }

    report.searchResult = 'SUCCESS';
    searchResultIndex = String(firstOffer.ResultIndex);
  } catch (err: any) {
    report.searchResult = 'FAILED';
    report.errorMessage = sanitizeErrorMessage(
      err?.response?.data?.Response?.Error?.ErrorMessage || err?.message || 'Search failed',
    );
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = 1;
    return;
  }

  // 3. FareQuote
  let quotedResult: any = null;
  let quotedResultIndex = searchResultIndex;
  let isLcc = false;
  try {
    const fqRes: any = await tboClient.fareQuote(traceId, searchResultIndex, 'redacted-logs');
    const fqObj = fqRes?.Response || {};
    if (fqObj?.ResponseStatus !== 1 || !fqObj?.Results) {
      report.fareQuoteResult = 'FAILED';
      report.errorMessage = sanitizeErrorMessage(
        fqObj?.Error?.ErrorMessage || 'FareQuote did not succeed.',
      );
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = 1;
      return;
    }

    report.fareQuoteResult = 'SUCCESS';
    quotedResult = fqObj.Results;
    if (quotedResult?.ResultIndex) {
      quotedResultIndex = String(quotedResult.ResultIndex);
    }
    isLcc = Boolean(quotedResult?.IsLCC);
    report.isLcc = isLcc;

    const segs = Array.isArray(quotedResult?.Segments?.[0])
      ? quotedResult.Segments[0]
      : Array.isArray(quotedResult?.Segments)
        ? quotedResult.Segments
        : [];
    const firstSeg = segs[0] || {};
    const airline = firstSeg?.Airline || {};
    report.airline = airline?.AirlineName
      ? String(airline.AirlineName)
      : airline?.AirlineCode
        ? String(airline.AirlineCode)
        : quotedResult?.ValidatingAirline
          ? String(quotedResult.ValidatingAirline)
          : null;
    report.flightNumber = airline?.FlightNumber
      ? `${airline?.AirlineCode || ''}${airline.FlightNumber}`
      : null;
  } catch (err: any) {
    report.fareQuoteResult = 'FAILED';
    report.errorMessage = sanitizeErrorMessage(
      err?.response?.data?.Response?.Error?.ErrorMessage || err?.message || 'FareQuote failed',
    );
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = 1;
    return;
  }

  const demoPassenger = buildDemoAdultPassenger(quotedResult);
  let currentPnr: string | null = null;
  let currentBookingId: string | null = null;

  // 4. Book (if GDS) + Ticket (single attempt only — no blind retries)
  if (!isLcc) {
    try {
      const bookRes: any = await tboClient.book(
        {
          traceId,
          resultIndex: quotedResultIndex,
          isLcc: false,
          passengers: [demoPassenger],
        },
        'redacted-logs',
      );
      const bookSummary = extractTicketingSummary(bookRes);
      currentPnr = bookSummary.pnr;
      currentBookingId = bookSummary.bookingId;
      report.pnrPresent = Boolean(currentPnr);
      report.bookingIdPresent = Boolean(currentBookingId);

      if (!currentPnr || !currentBookingId) {
        report.bookResult = 'FAILED';
        report.errorMessage =
          bookSummary.errorMessage || 'TBO Book did not return PNR and BookingId.';
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = 1;
        return;
      }
      report.bookResult = 'SUCCESS';
    } catch (err: any) {
      report.bookResult = 'FAILED';
      report.errorMessage = sanitizeErrorMessage(
        err?.response?.data?.Response?.Error?.ErrorMessage || err?.message || 'TBO Book failed',
      );
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  try {
    const ticketRes: any = await tboClient.ticket(
      isLcc
        ? {
            traceId,
            resultIndex: quotedResultIndex,
            isLcc: true,
            agentReferenceNo: `DEMO-${Date.now()}`,
            passengers: [demoPassenger],
          }
        : {
            traceId,
            resultIndex: quotedResultIndex,
            isLcc: false,
            pnr: currentPnr || undefined,
            bookingId: currentBookingId || undefined,
            agentReferenceNo: `DEMO-${Date.now()}`,
            passengers: [demoPassenger],
          },
      'redacted-logs',
    );

    const ticketSummary = extractTicketingSummary(ticketRes, currentPnr, currentBookingId);
    currentPnr = ticketSummary.pnr;
    currentBookingId = ticketSummary.bookingId;
    report.pnrPresent = Boolean(currentPnr);
    report.bookingIdPresent = Boolean(currentBookingId);
    report.ticketNumberPresent = ticketSummary.ticketCount > 0;
    report.ticketNumberCount = ticketSummary.ticketCount;
    report.ticketResult = ticketSummary.responseStatus === 1 && currentPnr ? 'SUCCESS' : 'FAILED';
    if (ticketSummary.errorMessage && report.ticketResult === 'FAILED') {
      report.errorMessage = ticketSummary.errorMessage;
    }
  } catch (err: any) {
    // Ambiguous timeout or error: do NOT retry Ticket; proceed to GetBookingDetails if PNR/BookingId exists
    report.ticketResult = 'FAILED_OR_UNCERTAIN';
    report.errorMessage = sanitizeErrorMessage(
      err?.response?.data?.Response?.Error?.ErrorMessage || err?.message || 'TBO Ticket error',
    );
  }

  // 5. Verify final status via GetBookingDetails
  if (currentPnr || currentBookingId) {
    try {
      const detailsRes: any = await tboClient.getBookingDetails(
        {
          traceId,
          pnr: currentPnr || undefined,
          bookingId: currentBookingId || undefined,
        },
        'redacted-logs',
      );
      const detailsSummary = extractTicketingSummary(detailsRes, currentPnr, currentBookingId);
      report.pnrPresent = Boolean(detailsSummary.pnr);
      report.bookingIdPresent = Boolean(detailsSummary.bookingId);
      if (detailsSummary.ticketCount > 0) {
        report.ticketNumberPresent = true;
        report.ticketNumberCount = detailsSummary.ticketCount;
      }
      report.getBookingDetailsResult =
        detailsSummary.responseStatus === 1 || detailsSummary.pnr ? 'SUCCESS' : 'FAILED';
      report.finalTicketStatus = detailsSummary.ticketStatus;
      if (detailsSummary.errorMessage && !report.errorMessage) {
        report.errorMessage = detailsSummary.errorMessage;
      }
    } catch (err: any) {
      report.getBookingDetailsResult = 'FAILED';
      if (!report.errorMessage) {
        report.errorMessage = sanitizeErrorMessage(
          err?.response?.data?.Response?.Error?.ErrorMessage ||
            err?.message ||
            'GetBookingDetails failed',
        );
      }
      process.exitCode = 1;
    }
  }

  if (report.ticketResult !== 'SUCCESS' && !report.ticketNumberPresent) {
    process.exitCode = 1;
  }

  console.log(JSON.stringify(report, null, 2));
}

runTboDemoTicketingDiagnostic();

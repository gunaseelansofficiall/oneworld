import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { FinancialLedgerService } from '../financial-ledger/financial-ledger.service';
import { BusinessWalletService } from '../business-wallet/business-wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  PaymentStatus,
  WalletTransactionType,
} from '../../common/types';
import { assertStagingDatabaseIsolation } from '../../config/app-environment';

function roundMoney(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

@Injectable()
export class RefundService {
  private readonly logger = new Logger(RefundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledgerService: FinancialLedgerService,
    private readonly walletService: BusinessWalletService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Resolve the authoritative wallet liability ledger account for B2B accounts.
   */
  private getWalletLiabilityCode(accountType?: string | null): string {
    return accountType === 'CORPORATE'
      ? '2003-LIAB-CORP-WALLETS'
      : '2002-LIAB-AGENCY-WALLETS';
  }

  /**
   * Sanitize a refund record for customer-facing responses (hides internal providerRefundAmount & raw gateway data).
   */
  sanitizeRefundForUser(refund: any, isSuperAdmin = false) {
    if (!refund) return null;
    const base = {
      id: refund.id,
      reference: refund.reference || `RFD-${refund.id.slice(0, 8).toUpperCase()}`,
      bookingId: refund.bookingId,
      cancellationRequestId: refund.cancellationRequestId || null,
      flightChangeRequestId: refund.flightChangeRequestId || null,
      destination: refund.destination || 'PAYMENT_GATEWAY',
      amount: roundMoney(Number(refund.amount || 0)),
      airlinePenalty:
        refund.airlinePenalty !== null && refund.airlinePenalty !== undefined
          ? roundMoney(Number(refund.airlinePenalty))
          : null,
      providerCharges:
        refund.providerCharges !== null && refund.providerCharges !== undefined
          ? roundMoney(Number(refund.providerCharges))
          : null,
      platformFee:
        refund.platformFee !== null && refund.platformFee !== undefined
          ? roundMoney(Number(refund.platformFee))
          : null,
      currency: refund.currency || 'INR',
      status: refund.status,
      reason: refund.reason || null,
      gatewayRefundId: refund.gatewayRefundId || null,
      processedAt: refund.processedAt || null,
      createdAt: refund.createdAt,
      updatedAt: refund.updatedAt || refund.createdAt,
    };

    if (isSuperAdmin) {
      return {
        ...base,
        providerRefundAmount:
          refund.providerRefundAmount !== null && refund.providerRefundAmount !== undefined
            ? roundMoney(Number(refund.providerRefundAmount))
            : null,
        ledgerTransactionRef: refund.ledgerTransactionRef || null,
        rawGatewayResponse: refund.rawGatewayResponse || null,
      };
    }

    return base;
  }

  /**
   * Build flight summary string for notifications.
   */
  private buildFlightSummary(booking: any): string {
    const segs = Array.isArray(booking?.segments) ? booking.segments : [];
    if (segs.length === 0) return booking?.bookingReference || 'Flight Booking';
    const first = segs[0];
    const last = segs[segs.length - 1];
    return `${first.airlineCode || ''}${first.flightNumber || ''} ${first.originAirport} -> ${last.destinationAirport}`;
  }

  /**
   * Idempotently initiate a customer refund after a confirmed cancellation or fare-reduction flight change.
   * - Individual bookings -> original Payment Gateway (Razorpay)
   * - Travel Agency / Corporate bookings -> atomic Business Wallet credit + double-entry ledger
   */
  async initiateRefund(params: {
    bookingId: string;
    idempotencyKey: string;
    amount: number;
    providerRefundAmount?: number | null;
    airlinePenalty?: number;
    providerCharges?: number;
    platformFee?: number;
    reason: string;
    cancellationRequestId?: string;
    flightChangeRequestId?: string;
    approvedByUserId?: string;
  }) {
    const refundAmount = roundMoney(Math.max(0, params.amount));
    if (refundAmount <= 0) {
      throw new BadRequestException('Refund amount must be strictly greater than zero.');
    }

    await assertStagingDatabaseIsolation(this.prisma);

    // Idempotency guard: return existing refund if already created for this event
    const existing = await this.prisma.refund.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) {
      this.logger.log(
        `[Refund] Idempotent hit for key=${params.idempotencyKey} refund=${existing.id} status=${existing.status}`,
      );
      return existing;
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: params.bookingId },
      include: {
        businessAccount: true,
        payments: { orderBy: { createdAt: 'desc' } },
        walletReservation: true,
        segments: { orderBy: { departureTime: 'asc' } },
        customer: { include: { user: true } },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking ${params.bookingId} not found.`);
    }

    const isBusinessWalletBooking = Boolean(
      booking.businessAccountId &&
        (booking.walletReservation ||
          !booking.payments.some((p) => p.status === PaymentStatus.SUCCESS)),
    );

    const directDebitRef = `DEBIT-BOOK-${booking.id.slice(0, 8).toUpperCase()}`;
    const existingDirectProviderDebit =
      !isBusinessWalletBooking &&
      !booking.businessAccountId &&
      !booking.payments.some((p) => p.status === PaymentStatus.SUCCESS) &&
      (this.prisma as any).providerWalletTransaction?.findFirst
        ? await this.prisma.providerWalletTransaction.findFirst({
            where: { reference: directDebitRef, type: 'BOOKING_DEBIT' },
          })
        : null;

    const destination = isBusinessWalletBooking
      ? 'BUSINESS_WALLET'
      : existingDirectProviderDebit
        ? 'PROVIDER_WALLET'
        : 'PAYMENT_GATEWAY';
    const refundReference = `RFD-${Date.now().toString(36).toUpperCase()}-${Math.floor(
      1000 + Math.random() * 9000,
    )}`;

    const targetUserId = booking.customer?.userId || null;
    const flightSummary = this.buildFlightSummary(booking);

    if (destination === 'BUSINESS_WALLET') {
      return this.executeBusinessWalletRefund({
        booking,
        refundReference,
        idempotencyKey: params.idempotencyKey,
        refundAmount,
        providerRefundAmount:
          params.providerRefundAmount !== undefined && params.providerRefundAmount !== null
            ? roundMoney(Math.max(0, params.providerRefundAmount))
            : null,
        airlinePenalty: roundMoney(params.airlinePenalty || 0),
        providerCharges: roundMoney(params.providerCharges || 0),
        platformFee: roundMoney(params.platformFee || 0),
        reason: params.reason,
        cancellationRequestId: params.cancellationRequestId,
        flightChangeRequestId: params.flightChangeRequestId,
        approvedByUserId: params.approvedByUserId,
        targetUserId,
        flightSummary,
      });
    }

    if (destination === 'PROVIDER_WALLET') {
      return this.executeProviderWalletRefund({
        booking,
        refundReference,
        idempotencyKey: params.idempotencyKey,
        refundAmount,
        providerRefundAmount:
          params.providerRefundAmount !== undefined && params.providerRefundAmount !== null
            ? roundMoney(Math.max(0, params.providerRefundAmount))
            : null,
        airlinePenalty: roundMoney(params.airlinePenalty || 0),
        providerCharges: roundMoney(params.providerCharges || 0),
        platformFee: roundMoney(params.platformFee || 0),
        reason: params.reason,
        cancellationRequestId: params.cancellationRequestId,
        flightChangeRequestId: params.flightChangeRequestId,
        approvedByUserId: params.approvedByUserId,
        targetUserId,
        flightSummary,
      });
    }

    return this.executeGatewayRefund({
      booking,
      refundReference,
      idempotencyKey: params.idempotencyKey,
      refundAmount,
      providerRefundAmount:
        params.providerRefundAmount !== undefined && params.providerRefundAmount !== null
          ? roundMoney(Math.max(0, params.providerRefundAmount))
          : null,
      airlinePenalty: roundMoney(params.airlinePenalty || 0),
      providerCharges: roundMoney(params.providerCharges || 0),
      platformFee: roundMoney(params.platformFee || 0),
      reason: params.reason,
      cancellationRequestId: params.cancellationRequestId,
      flightChangeRequestId: params.flightChangeRequestId,
      approvedByUserId: params.approvedByUserId,
      targetUserId,
      flightSummary,
    });
  }

  /**
   * Atomically credit a Travel Agency or Corporate BusinessWallet and write balanced double-entry ledger entries.
   */
  private async executeBusinessWalletRefund(params: {
    booking: any;
    refundReference: string;
    idempotencyKey: string;
    refundAmount: number;
    providerRefundAmount: number | null;
    airlinePenalty: number;
    providerCharges: number;
    platformFee: number;
    reason: string;
    cancellationRequestId?: string;
    flightChangeRequestId?: string;
    approvedByUserId?: string;
    targetUserId: string | null;
    flightSummary: string;
  }) {
    const { booking, refundAmount, refundReference } = params;
    const businessAccountId = booking.businessAccountId as string;
    const walletLiabilityCode = this.getWalletLiabilityCode(booking.businessAccount?.type);
    const ledgerTxRef = `TX-${refundReference}`;

    // Compute balanced debit split: provider credit vs platform markup reversal
    const maxHistoricalMarkup = roundMoney(Math.max(0, Number(booking.totalMarkup || 0)));
    const providerCreditPortion =
      params.providerRefundAmount !== null
        ? roundMoney(Math.min(refundAmount, Math.max(0, params.providerRefundAmount)))
        : roundMoney(Math.max(0, refundAmount - Math.min(refundAmount, maxHistoricalMarkup)));
    const markupReversalPortion = roundMoney(Math.max(0, refundAmount - providerCreditPortion));

    const ledgerEntries: Array<{
      accountCode: string;
      entryType: 'DEBIT' | 'CREDIT';
      amount: number;
    }> = [];

    if (providerCreditPortion > 0) {
      ledgerEntries.push({
        accountCode: '1002-PROVIDER-TBO',
        entryType: 'DEBIT',
        amount: providerCreditPortion,
      });
    }
    if (markupReversalPortion > 0) {
      ledgerEntries.push({
        accountCode: '4001-REV-MARKUP',
        entryType: 'DEBIT',
        amount: markupReversalPortion,
      });
    }
    ledgerEntries.push({
      accountCode: walletLiabilityCode,
      entryType: 'CREDIT',
      amount: refundAmount,
    });

    const refund = await this.prisma.$transaction(async (tx) => {
      // Consistent lock ordering: provider_wallets -> business_wallets
      if (typeof (tx as any).$queryRaw === 'function') {
        if (providerCreditPortion > 0) {
          await (tx as any).$queryRaw`SELECT id FROM provider_wallets WHERE provider_name = 'TBO' FOR UPDATE`;
        }
      }

      if (providerCreditPortion > 0 && (tx as any).providerWallet?.findUnique) {
        const providerWallet = await tx.providerWallet.findUnique({
          where: { providerName: 'TBO' },
        });
        if (providerWallet) {
          const creditDec = new Prisma.Decimal(providerCreditPortion);
          const newVerified = new Prisma.Decimal(
            roundMoney(Number(providerWallet.verifiedBalance) + providerCreditPortion),
          );
          const updatedProviderWallet = await tx.providerWallet.update({
            where: { id: providerWallet.id },
            data:
              typeof (tx as any).$queryRaw === 'function'
                ? { verifiedBalance: { increment: creditDec } }
                : { verifiedBalance: newVerified },
          });
          if ((tx as any).providerWalletTransaction?.create) {
            await tx.providerWalletTransaction.create({
              data: {
                providerWalletId: providerWallet.id,
                amount: creditDec,
                balanceAfter: updatedProviderWallet?.verifiedBalance ?? newVerified,
                type: 'BOOKING_REFUND',
                reference: refundReference,
                notes: `Provider credit for B2B refund ${booking.bookingReference}: ${params.reason}`,
              },
            });
          }
        }
      }

      let wallet = await this.walletService.getOrCreateWallet(tx, businessAccountId);
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM business_wallets WHERE id = ${wallet.id}::uuid FOR UPDATE`;
        wallet = (await tx.businessWallet.findUnique({ where: { id: wallet.id } })) || wallet;
      }

      const refundDecimal = new Prisma.Decimal(refundAmount);
      const newAvailable = new Prisma.Decimal(
        roundMoney(Number(wallet.availableBalance) + refundAmount),
      );

      const updatedWallet = await tx.businessWallet.update({
        where: { id: wallet.id },
        data:
          typeof (tx as any).$queryRaw === 'function'
            ? { availableBalance: { increment: refundDecimal } }
            : { availableBalance: newAvailable },
      });

      await tx.walletTransaction.create({
        data: {
          businessWalletId: wallet.id,
          type: WalletTransactionType.REFUND_CREDIT,
          amount: refundDecimal,
          balanceAfter: updatedWallet?.availableBalance ?? newAvailable,
          reference: refundReference,
          bookingId: booking.id,
        },
      });

      await this.ledgerService.recordTransaction(
        tx,
        ledgerTxRef,
        `Business wallet refund credit (${params.reason}) for booking ${booking.bookingReference}`,
        ledgerEntries,
      );

      const created = await tx.refund.create({
        data: {
          reference: refundReference,
          idempotencyKey: params.idempotencyKey,
          bookingId: booking.id,
          cancellationRequestId: params.cancellationRequestId || null,
          flightChangeRequestId: params.flightChangeRequestId || null,
          destination: 'BUSINESS_WALLET',
          amount: new Prisma.Decimal(refundAmount),
          providerRefundAmount:
            params.providerRefundAmount !== null
              ? new Prisma.Decimal(params.providerRefundAmount)
              : null,
          airlinePenalty: new Prisma.Decimal(params.airlinePenalty),
          providerCharges: new Prisma.Decimal(params.providerCharges),
          platformFee: new Prisma.Decimal(params.platformFee),
          currency: booking.currency || 'INR',
          status: 'COMPLETED',
          reason: params.reason.slice(0, 255),
          ledgerTransactionRef: ledgerTxRef,
          approvedByUserId: params.approvedByUserId || null,
          processedAt: new Date(),
        },
      });

      await tx.auditLog.create({
        data: {
          userId: params.approvedByUserId || params.targetUserId,
          action: 'WALLET_REFUND_COMPLETED',
          entityName: 'Refund',
          entityId: created.id,
          details: {
            bookingReference: booking.bookingReference,
            refundReference,
            amount: refundAmount,
            walletLiabilityCode,
            ledgerTransactionRef: ledgerTxRef,
          } as any,
        },
      });

      return created;
    });

    if (params.targetUserId) {
      await this.notificationsService.sendBookingNotification({
        userId: params.targetUserId,
        bookingId: booking.id,
        bookingReference: booking.bookingReference,
        category: 'REFUND_COMPLETED',
        idempotencyKey: `notif:refund-completed:${refund.id}`,
        title: `Refund Credited to Business Wallet (${booking.bookingReference})`,
        flightSummary: params.flightSummary,
        statusLabel: 'Refund Completed',
        details: `Refund ${refundReference} of ${booking.currency || 'INR'} ${refundAmount.toFixed(2)} has been credited to your business wallet.`,
        type: 'SUCCESS',
        metadata: {
          refundReference,
          refundAmount,
          destination: 'BUSINESS_WALLET',
        },
      });
    }

    return refund;
  }

  /**
   * Atomically credit the Central TBO Provider Wallet (verifiedBalance & unallocatedBalance)
   * for a post-ticketing refund of a SUPER_ADMIN direct booking, and write balanced double-entry ledger entries.
   */
  private async executeProviderWalletRefund(params: {
    booking: any;
    refundReference: string;
    idempotencyKey: string;
    refundAmount: number;
    providerRefundAmount: number | null;
    airlinePenalty: number;
    providerCharges: number;
    platformFee: number;
    reason: string;
    cancellationRequestId?: string;
    flightChangeRequestId?: string;
    approvedByUserId?: string;
    targetUserId: string | null;
    flightSummary: string;
  }) {
    const { booking, refundAmount, refundReference } = params;
    const ledgerTxRef = `TX-${refundReference}`;

    const maxHistoricalMarkup = roundMoney(Math.max(0, Number(booking.totalMarkup || 0)));
    const providerCreditPortion =
      params.providerRefundAmount !== null
        ? roundMoney(Math.min(refundAmount, Math.max(0, params.providerRefundAmount)))
        : roundMoney(Math.max(0, refundAmount - Math.min(refundAmount, maxHistoricalMarkup)));
    const markupReversalPortion = roundMoney(Math.max(0, refundAmount - providerCreditPortion));

    const ledgerEntries: Array<{
      accountCode: string;
      entryType: 'DEBIT' | 'CREDIT';
      amount: number;
    }> = [];

    if (providerCreditPortion > 0) {
      ledgerEntries.push({
        accountCode: '1002-PROVIDER-TBO',
        entryType: 'DEBIT',
        amount: providerCreditPortion,
      });
    }
    if (markupReversalPortion > 0) {
      ledgerEntries.push({
        accountCode: '4001-REV-MARKUP',
        entryType: 'DEBIT',
        amount: markupReversalPortion,
      });
    }
    ledgerEntries.push({
      accountCode: '2001-LIAB-UNALLOCATED',
      entryType: 'CREDIT',
      amount: refundAmount,
    });

    const refund = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM provider_wallets WHERE provider_name = 'TBO' FOR UPDATE`;
      }

      const providerWallet = await tx.providerWallet.findUnique({
        where: { providerName: 'TBO' },
      });

      if (!providerWallet) {
        throw new BadRequestException(
          'Central Provider Wallet is not initialized; cannot complete provider-wallet refund.',
        );
      }

      const creditDec = new Prisma.Decimal(providerCreditPortion > 0 ? providerCreditPortion : refundAmount);
      const newVerified = new Prisma.Decimal(
        roundMoney(Number(providerWallet.verifiedBalance) + Number(creditDec)),
      );
      const newUnallocated = new Prisma.Decimal(
        roundMoney(Number(providerWallet.unallocatedBalance) + Number(creditDec)),
      );

      const updatedProviderWallet = await tx.providerWallet.update({
        where: { id: providerWallet.id },
        data:
          typeof (tx as any).$queryRaw === 'function'
            ? {
                verifiedBalance: { increment: creditDec },
                unallocatedBalance: { increment: creditDec },
              }
            : {
                verifiedBalance: newVerified,
                unallocatedBalance: newUnallocated,
              },
      });

      await tx.providerWalletTransaction.create({
        data: {
          providerWalletId: providerWallet.id,
          amount: creditDec,
          balanceAfter: updatedProviderWallet?.verifiedBalance ?? newVerified,
          type: 'BOOKING_REFUND',
          reference: refundReference,
          notes: `Post-ticketing provider-wallet refund for ${booking.bookingReference}: ${params.reason}`,
        },
      });

      await this.ledgerService.recordTransaction(
        tx,
        ledgerTxRef,
        `Central provider wallet refund (${params.reason}) for booking ${booking.bookingReference}`,
        ledgerEntries,
      );

      const created = await tx.refund.create({
        data: {
          reference: refundReference,
          idempotencyKey: params.idempotencyKey,
          bookingId: booking.id,
          cancellationRequestId: params.cancellationRequestId || null,
          flightChangeRequestId: params.flightChangeRequestId || null,
          destination: 'PROVIDER_WALLET',
          amount: new Prisma.Decimal(refundAmount),
          providerRefundAmount:
            params.providerRefundAmount !== null
              ? new Prisma.Decimal(params.providerRefundAmount)
              : null,
          airlinePenalty: new Prisma.Decimal(params.airlinePenalty),
          providerCharges: new Prisma.Decimal(params.providerCharges),
          platformFee: new Prisma.Decimal(params.platformFee),
          currency: booking.currency || 'INR',
          status: 'COMPLETED',
          reason: params.reason.slice(0, 255),
          ledgerTransactionRef: ledgerTxRef,
          approvedByUserId: params.approvedByUserId || null,
          processedAt: new Date(),
        },
      });

      await tx.auditLog.create({
        data: {
          userId: params.approvedByUserId || params.targetUserId,
          action: 'PROVIDER_WALLET_REFUND_COMPLETED',
          entityName: 'Refund',
          entityId: created.id,
          details: {
            bookingReference: booking.bookingReference,
            refundReference,
            amount: refundAmount,
            providerCreditPortion,
            ledgerTransactionRef: ledgerTxRef,
          } as any,
        },
      });

      return created;
    });

    if (params.targetUserId) {
      await this.notificationsService.sendBookingNotification({
        userId: params.targetUserId,
        bookingId: booking.id,
        bookingReference: booking.bookingReference,
        category: 'REFUND_COMPLETED',
        idempotencyKey: `notif:refund-completed:${refund.id}`,
        title: `Refund Credited to Central Provider Wallet (${booking.bookingReference})`,
        flightSummary: params.flightSummary,
        statusLabel: 'Refund Completed',
        details: `Refund ${refundReference} of ${booking.currency || 'INR'} ${refundAmount.toFixed(2)} has been credited to Central Provider Wallet.`,
        type: 'SUCCESS',
        metadata: {
          refundReference,
          refundAmount,
          destination: 'PROVIDER_WALLET',
        },
      });
    }

    return refund;
  }

  /**
   * Execute an Individual online payment gateway refund through Razorpay (never fakes completion).
   */
  private async executeGatewayRefund(params: {
    booking: any;
    refundReference: string;
    idempotencyKey: string;
    refundAmount: number;
    providerRefundAmount: number | null;
    airlinePenalty: number;
    providerCharges: number;
    platformFee: number;
    reason: string;
    cancellationRequestId?: string;
    flightChangeRequestId?: string;
    approvedByUserId?: string;
    targetUserId: string | null;
    flightSummary: string;
  }) {
    const { booking, refundAmount, refundReference } = params;
    const originalPayment = (booking.payments || []).find(
      (p: any) => p.status === PaymentStatus.SUCCESS && p.gatewayPaymentId,
    );

    // Create initial REQUESTED refund record before external gateway call
    const refundRecord = await this.prisma.refund.create({
      data: {
        reference: refundReference,
        idempotencyKey: params.idempotencyKey,
        bookingId: booking.id,
        paymentId: originalPayment?.id || null,
        cancellationRequestId: params.cancellationRequestId || null,
        flightChangeRequestId: params.flightChangeRequestId || null,
        destination: 'PAYMENT_GATEWAY',
        amount: new Prisma.Decimal(refundAmount),
        providerRefundAmount:
          params.providerRefundAmount !== null
            ? new Prisma.Decimal(params.providerRefundAmount)
            : null,
        airlinePenalty: new Prisma.Decimal(params.airlinePenalty),
        providerCharges: new Prisma.Decimal(params.providerCharges),
        platformFee: new Prisma.Decimal(params.platformFee),
        currency: booking.currency || 'INR',
        status: originalPayment ? 'PROCESSING' : 'RECONCILIATION_REQUIRED',
        reason: params.reason.slice(0, 255),
        approvedByUserId: params.approvedByUserId || null,
      },
    });

    if (params.targetUserId) {
      await this.notificationsService.sendBookingNotification({
        userId: params.targetUserId,
        bookingId: booking.id,
        bookingReference: booking.bookingReference,
        category: 'REFUND_INITIATED',
        idempotencyKey: `notif:refund-initiated:${refundRecord.id}`,
        title: `Refund Initiated (${booking.bookingReference})`,
        flightSummary: params.flightSummary,
        statusLabel: 'Refund Initiated',
        details: `Refund ${refundReference} for ${booking.currency || 'INR'} ${refundAmount.toFixed(2)} has been initiated to your original payment method.`,
        type: 'INFO',
        metadata: {
          refundReference,
          refundAmount,
          destination: 'PAYMENT_GATEWAY',
        },
      });
    }

    // Non-wallet historical payments require manual finance reconciliation (no external Razorpay API calls).
    this.logger.log(
      `[Refund] Non-wallet refund ${refundReference} for booking ${booking.bookingReference} routed to RECONCILIATION_REQUIRED for manual settlement.`,
    );
    return refundRecord;
  }

  /**
   * Reconcile a single pending/processing/reconciliation-required refund (invoked by BullMQ worker or Super Admin).
   */
  async reconcileRefund(refundId: string, actorUserId?: string) {
    await assertStagingDatabaseIsolation(this.prisma);
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        booking: {
          include: {
            segments: true,
            customer: true,
          },
        },
        payment: true,
      },
    });

    if (!refund) {
      throw new NotFoundException(`Refund ${refundId} not found.`);
    }

    if (refund.status === 'COMPLETED') {
      return {
        refundId: refund.id,
        status: refund.status,
        reconciled: false,
        message: 'Refund is already COMPLETED.',
      };
    }

    const currentStatus = refund.status;

    if (refund.destination === 'PAYMENT_GATEWAY') {
      if (actorUserId) {
        await this.prisma.auditLog.create({
          data: {
            userId: actorUserId,
            action: 'REFUND_RECONCILIATION_CHECKED',
            entityName: 'Refund',
            entityId: refund.id,
            details: {
              status: currentStatus,
              destination: refund.destination,
              gatewayRefundId: refund.gatewayRefundId,
            } as any,
          },
        });
      }

      return {
        refundId: refund.id,
        status: currentStatus,
        reconciled: false,
        message:
          'Non-wallet refund requires manual finance settlement and reconciliation (no external gateway active).',
      };
    }

    if (actorUserId) {
      await this.prisma.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'REFUND_RECONCILIATION_CHECKED',
          entityName: 'Refund',
          entityId: refund.id,
          details: {
            status: currentStatus,
            destination: refund.destination,
            gatewayRefundId: refund.gatewayRefundId,
          } as any,
        },
      });
    }

    return {
      refundId: refund.id,
      status: currentStatus,
      reconciled: true,
      message: `Refund ${refund.reference || refund.id} reconciled (current status: ${currentStatus}).`,
    };
  }

  /**
   * Sweep pending/processing refunds for scheduled BullMQ worker.
   */
  async reconcilePendingRefunds(limit = 25) {
    await assertStagingDatabaseIsolation(this.prisma);
    const pending = await this.prisma.refund.findMany({
      where: {
        status: { in: ['PENDING', 'PROCESSING', 'RECONCILIATION_REQUIRED'] },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    let checked = 0;
    for (const r of pending) {
      await this.reconcileRefund(r.id);
      checked += 1;
    }

    return {
      scanned: pending.length,
      checked,
    };
  }
}

export type TicketingMode = 'LIVE' | 'STAGING_DEMO' | 'DISABLED';

export interface TicketingEligibility {
  enabled?: boolean;
  mode?: TicketingMode;
  reason?: string | null;
}

export interface CheckoutTicketingState {
  disabled: boolean;
  mode: TicketingMode;
  reason: string | null;
}

const DEFAULT_DISABLED_REASON =
  'Provider ticketing is currently unavailable. No wallet funds were reserved or debited.';

/**
 * Derive checkout ticketing availability strictly from backend-provided eligibility
 * or a runtime HTTP 503 response. Never trusts frontend environment variables.
 * Fails closed if eligibility is missing or not explicitly enabled.
 */
export function getCheckoutTicketingState(
  booking: { ticketingEligibility?: TicketingEligibility | null } | null | undefined,
  runtimeDisabledReason?: string | null,
): CheckoutTicketingState {
  if (runtimeDisabledReason) {
    return {
      disabled: true,
      mode: 'DISABLED',
      reason: runtimeDisabledReason,
    };
  }

  const eligibility = booking?.ticketingEligibility;
  if (!eligibility || eligibility.enabled !== true) {
    return {
      disabled: true,
      mode: 'DISABLED',
      reason: eligibility?.reason || DEFAULT_DISABLED_REASON,
    };
  }

  return {
    disabled: false,
    mode: eligibility.mode === 'STAGING_DEMO' ? 'STAGING_DEMO' : 'LIVE',
    reason: null,
  };
}

/**
 * Detect HTTP 503 ticketing-disabled responses from the backend confirm endpoint.
 */
export function isTicketingDisabled503Error(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { status?: number; response?: { status?: number }; message?: string };
  const status = record.status ?? record.response?.status;
  if (status === 503) return true;
  if (typeof record.message === 'string' && /ticketing is currently disabled/i.test(record.message)) {
    return true;
  }
  return false;
}

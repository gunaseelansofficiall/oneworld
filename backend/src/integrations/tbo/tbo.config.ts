import { resolveAppEnvironment } from '../../config/app-environment';

export interface TboConfig {
  authUrl: string;
  airUrl: string;
  clientId: string;
  userName: string;
  password?: string;
  endUserIp: string;
  agencyCode: string;
  environment: 'STAGING' | 'PRODUCTION';
  liveTicketingEnabled: boolean;
  stagingDemoTicketingEnabled: boolean;
  stagingPostBookingEnabled: boolean;
  postBookingEnabled: boolean;
  demoBusinessAccountCode: string;
  searchTimeoutMs: number;
  fareQuoteTimeoutMs: number;
  authTimeoutMs: number;
}

export interface TboStatusLabels {
  environmentLabel: 'Staging / Certification' | 'Production Environment';
  ticketingLabel:
    | 'Live Ticketing Enabled'
    | 'Staging Demo Ticketing Enabled'
    | 'Live Ticketing Disabled';
  modeLabel: string;
}

export function canExecuteTicketing(
  config: Pick<TboConfig, 'environment' | 'liveTicketingEnabled' | 'stagingDemoTicketingEnabled'>,
): boolean {
  const appEnv = resolveAppEnvironment();
  if (appEnv === 'LOCAL') {
    return false;
  }
  if (config.environment === 'PRODUCTION') {
    return config.liveTicketingEnabled === true;
  }
  return config.stagingDemoTicketingEnabled === true && !config.liveTicketingEnabled;
}

export function isStagingDemoTicketing(
  config: Pick<TboConfig, 'environment' | 'stagingDemoTicketingEnabled'>,
): boolean {
  return config.environment === 'STAGING' && config.stagingDemoTicketingEnabled === true;
}

export function canExecutePostBooking(
  config: Pick<
    TboConfig,
    'environment' | 'liveTicketingEnabled' | 'postBookingEnabled' | 'stagingPostBookingEnabled'
  >,
): boolean {
  if (config.environment === 'STAGING') {
    return config.stagingPostBookingEnabled === true;
  }
  return config.liveTicketingEnabled === true && config.postBookingEnabled === true;
}

export function getTboStatusLabels(
  config: Pick<TboConfig, 'environment' | 'liveTicketingEnabled'> &
    Partial<Pick<TboConfig, 'stagingDemoTicketingEnabled'>>,
): TboStatusLabels {
  const environmentLabel: TboStatusLabels['environmentLabel'] =
    config.environment === 'PRODUCTION'
      ? 'Production Environment'
      : 'Staging / Certification';
  const ticketingLabel: TboStatusLabels['ticketingLabel'] =
    config.environment === 'PRODUCTION'
      ? config.liveTicketingEnabled
        ? 'Live Ticketing Enabled'
        : 'Live Ticketing Disabled'
      : config.stagingDemoTicketingEnabled
        ? 'Staging Demo Ticketing Enabled'
        : config.liveTicketingEnabled
          ? 'Live Ticketing Enabled'
          : 'Live Ticketing Disabled';

  const modeLabel =
    config.environment === 'PRODUCTION'
      ? config.liveTicketingEnabled
        ? 'PRODUCTION ENVIRONMENT | LIVE TICKETING ENABLED'
        : 'PRODUCTION ENVIRONMENT | LIVE TICKETING DISABLED'
      : `${environmentLabel} | ${ticketingLabel}`;

  return {
    environmentLabel,
    ticketingLabel,
    modeLabel,
  };
}

const PLACEHOLDER_MARKERS = ['YOUR_TBO_', 'PLACEHOLDER', 'CHANGE_ME', 'EXAMPLE'];

function isPlaceholder(value?: string): boolean {
  if (!value || !value.trim()) return true;
  const upper = value.trim().toUpperCase();
  return PLACEHOLDER_MARKERS.some((marker) => upper.includes(marker));
}

export const getTboConfig = (): TboConfig => {
  const liveTicketingEnabled = process.env.TBO_LIVE_TICKETING_ENABLED === 'true';
  const stagingDemoTicketingEnabled = process.env.TBO_STAGING_DEMO_TICKETING_ENABLED === 'true';
  const stagingPostBookingEnabled = process.env.TBO_STAGING_POST_BOOKING_ENABLED === 'true';
  const postBookingEnabled = process.env.TBO_POST_BOOKING_ENABLED === 'true';
  const demoBusinessAccountCode = (process.env.TBO_DEMO_BUSINESS_ACCOUNT_CODE || '').trim();
  const rawEnv = (process.env.TBO_ENVIRONMENT || '').trim().toUpperCase();
  const environment: 'STAGING' | 'PRODUCTION' =
    rawEnv === 'STAGING'
      ? 'STAGING'
      : rawEnv === 'PRODUCTION' || (liveTicketingEnabled && process.env.NODE_ENV === 'production')
        ? 'PRODUCTION'
        : 'STAGING';

  return {
    authUrl:
      process.env.TBO_AUTH_URL ||
      'http://sharedapi.tektravels.com/SharedData.svc/rest/Authenticate',
    airUrl:
      process.env.TBO_AIR_URL ||
      'http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest/',
    clientId: process.env.TBO_CLIENT_ID || 'ApiIntegrationNew',
    userName: process.env.TBO_USER_NAME || 'OneworldMaa',
    password: process.env.TBO_PASSWORD || '',
    endUserIp: process.env.TBO_END_USER_IP || '127.0.0.1',
    agencyCode: process.env.TBO_AGENCY_CODE || 'MAAO712',
    environment,
    liveTicketingEnabled,
    stagingDemoTicketingEnabled,
    stagingPostBookingEnabled,
    postBookingEnabled,
    demoBusinessAccountCode,
    searchTimeoutMs: parseInt(process.env.TBO_SEARCH_TIMEOUT_MS || '45000', 10),
    fareQuoteTimeoutMs: parseInt(process.env.TBO_FARE_QUOTE_TIMEOUT_MS || '25000', 10),
    authTimeoutMs: parseInt(process.env.TBO_AUTH_TIMEOUT_MS || '10000', 10),
  };
};

/**
 * Validate required TBO configuration at startup when ticketing is enabled.
 * Prevents misconfigured production or staging deployments from unsafe execution.
 */
export function validateTboStartupConfig(
  config: Omit<
    TboConfig,
    | 'stagingDemoTicketingEnabled'
    | 'stagingPostBookingEnabled'
    | 'postBookingEnabled'
    | 'demoBusinessAccountCode'
  > &
    Partial<
      Pick<
        TboConfig,
        | 'stagingDemoTicketingEnabled'
        | 'stagingPostBookingEnabled'
        | 'postBookingEnabled'
        | 'demoBusinessAccountCode'
      >
    >,
): {
  valid: boolean;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (config.environment === 'STAGING' && config.liveTicketingEnabled) {
    errors.push(
      'TBO_LIVE_TICKETING_ENABLED must remain false in STAGING. Use TBO_STAGING_DEMO_TICKETING_ENABLED=true for staging demo ticketing.',
    );
  }
  if (config.environment === 'PRODUCTION' && config.stagingDemoTicketingEnabled) {
    errors.push(
      'TBO_STAGING_DEMO_TICKETING_ENABLED cannot be true when TBO_ENVIRONMENT=PRODUCTION.',
    );
  }
  if (config.environment === 'PRODUCTION' && config.stagingPostBookingEnabled) {
    errors.push(
      'TBO_STAGING_POST_BOOKING_ENABLED cannot be true when TBO_ENVIRONMENT=PRODUCTION.',
    );
  }

  const ticketingActive =
    config.liveTicketingEnabled || config.stagingDemoTicketingEnabled;

  if (ticketingActive) {
    if (!config.authUrl || !/^https?:\/\//i.test(config.authUrl)) {
      errors.push('TBO_AUTH_URL must be a valid HTTP(S) URL when ticketing is enabled.');
    }
    if (!config.airUrl || !/^https?:\/\//i.test(config.airUrl)) {
      errors.push('TBO_AIR_URL must be a valid HTTP(S) URL when ticketing is enabled.');
    }
    if (config.environment === 'PRODUCTION') {
      if (config.authUrl && !/^https:\/\//i.test(config.authUrl)) {
        errors.push('TBO_AUTH_URL must use HTTPS in production when live ticketing is enabled.');
      }
      if (config.airUrl && !/^https:\/\//i.test(config.airUrl)) {
        errors.push('TBO_AIR_URL must use HTTPS in production when live ticketing is enabled.');
      }
      if (/tektravels\.com\/SharedData\.svc/i.test(config.authUrl) && !/^https:\/\//i.test(config.authUrl)) {
        errors.push('Staging HTTP TBO endpoint fallback is not allowed in production.');
      }
    }
    if (isPlaceholder(config.clientId)) {
      errors.push('TBO_CLIENT_ID is missing or placeholder while ticketing is enabled.');
    }
    if (isPlaceholder(config.userName)) {
      errors.push('TBO_USER_NAME is missing or placeholder while ticketing is enabled.');
    }
    if (isPlaceholder(config.password)) {
      errors.push('TBO_PASSWORD is required and cannot be placeholder while ticketing is enabled.');
    }
    if (!config.endUserIp || config.endUserIp === '0.0.0.0') {
      errors.push('TBO_END_USER_IP must be configured when ticketing is enabled.');
    }
    if (
      config.environment === 'PRODUCTION' &&
      (config.endUserIp === '127.0.0.1' || config.endUserIp.toLowerCase() === 'localhost' || config.endUserIp === '::1')
    ) {
      errors.push('TBO_END_USER_IP cannot be localhost/127.0.0.1 in production mode; configure whitelisted static egress IP.');
    }
    if (config.environment === 'STAGING' && config.stagingDemoTicketingEnabled && !config.demoBusinessAccountCode) {
      errors.push(
        'TBO_DEMO_BUSINESS_ACCOUNT_CODE is required when TBO_STAGING_DEMO_TICKETING_ENABLED=true.',
      );
    }
  } else if (process.env.NODE_ENV === 'production') {
    warnings.push(
      'TBO_LIVE_TICKETING_ENABLED is false in production; bookings will remain in PENDING_VERIFICATION until enabled.',
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

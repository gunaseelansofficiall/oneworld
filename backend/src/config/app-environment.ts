export type AppEnvironment = 'LOCAL' | 'STAGING' | 'PRODUCTION' | 'TEST';

export const APP_ENVIRONMENT_SETTING_KEY = 'app.environment';

export interface DatabaseIdentity {
  host: string;
  port: string;
  database: string;
}

export interface AppEnvironmentConfig {
  appEnvironment: AppEnvironment;
  isLocal: boolean;
  isStaging: boolean;
  isProduction: boolean;
  isTest: boolean;
  databaseUrl: string;
  productionDbHost: string;
  productionDbName: string;
  productionDatabaseUrl: string;
  expectedStagingDbHost: string;
  expectedStagingDbName: string;
}

/**
 * Resolve explicit application environment (LOCAL, STAGING, PRODUCTION, or TEST),
 * independent of NODE_ENV (which stays 'production' on Railway builds).
 */
export function resolveAppEnvironment(): AppEnvironment {
  const raw = (process.env.APP_ENVIRONMENT || '').trim().toUpperCase();
  if (raw === 'LOCAL' || raw === 'DEVELOPMENT') return 'LOCAL';
  if (raw === 'STAGING') return 'STAGING';
  if (raw === 'PRODUCTION') return 'PRODUCTION';
  if (raw === 'TEST') return 'TEST';
  if (raw !== '') {
    throw new Error(
      `Invalid APP_ENVIRONMENT="${raw}". Expected "LOCAL", "STAGING", "PRODUCTION", or "TEST".`,
    );
  }
  if (process.env.NODE_ENV === 'production') return 'PRODUCTION';
  if (process.env.NODE_ENV === 'test') return 'TEST';
  return 'LOCAL';
}

export function getAppEnvironmentConfig(): AppEnvironmentConfig {
  const appEnvironment = resolveAppEnvironment();
  return {
    appEnvironment,
    isLocal: appEnvironment === 'LOCAL',
    isStaging: appEnvironment === 'STAGING',
    isProduction: appEnvironment === 'PRODUCTION',
    isTest: appEnvironment === 'TEST',
    databaseUrl: (process.env.DATABASE_URL || '').trim(),
    productionDbHost: (process.env.PRODUCTION_DB_HOST || '').trim().toLowerCase(),
    productionDbName: (process.env.PRODUCTION_DB_NAME || '').trim().toLowerCase(),
    productionDatabaseUrl: (process.env.PRODUCTION_DATABASE_URL || '').trim(),
    expectedStagingDbHost: (process.env.EXPECTED_STAGING_DB_HOST || '').trim().toLowerCase(),
    expectedStagingDbName: (process.env.EXPECTED_STAGING_DB_NAME || '').trim().toLowerCase(),
  };
}

/**
 * Parse host, port, and database name from a PostgreSQL connection URL
 * without exposing credentials or query parameters.
 */
export function parseDatabaseIdentity(databaseUrl: string): DatabaseIdentity {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is missing.');
  }
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid database connection URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported DATABASE_URL protocol "${parsed.protocol}".`);
  }
  const host = (parsed.hostname || '').trim().toLowerCase();
  const port = (parsed.port || '5432').trim();
  const database = parsed.pathname.replace(/^\/+/, '').trim().toLowerCase();
  if (!host || !database) {
    throw new Error('DATABASE_URL must include both hostname and database name.');
  }
  return { host, port, database };
}

/**
 * Validate pre-connection environment & database isolation rules.
 * - LOCAL: allows a single local PostgreSQL database, blocks TBO_ENVIRONMENT=PRODUCTION,
 *   blocks TBO_LIVE_TICKETING_ENABLED=true, and refuses any configured production DB match.
 * - STAGING: requires production blocklist + expected staging DB allowlist + DB marker.
 * - PRODUCTION: retains strict production protections and rejects staging demo flags.
 */
export function validatePreConnectionIsolation(
  config: AppEnvironmentConfig = getAppEnvironmentConfig(),
): DatabaseIdentity {
  const tboEnv = (process.env.TBO_ENVIRONMENT || '').trim().toUpperCase();
  const liveTicketingEnabled = process.env.TBO_LIVE_TICKETING_ENABLED === 'true';
  const stagingDemoEnabled = process.env.TBO_STAGING_DEMO_TICKETING_ENABLED === 'true';
  const stagingPostBookingEnabled = process.env.TBO_STAGING_POST_BOOKING_ENABLED === 'true';

  if (config.isLocal) {
    if (tboEnv === 'PRODUCTION') {
      throw new Error(
        'FATAL: APP_ENVIRONMENT=LOCAL cannot run with TBO_ENVIRONMENT=PRODUCTION.',
      );
    }
    if (liveTicketingEnabled) {
      throw new Error(
        'FATAL: TBO_LIVE_TICKETING_ENABLED must remain false in LOCAL development.',
      );
    }

    const dbIdentity = config.databaseUrl
      ? parseDatabaseIdentity(config.databaseUrl)
      : { host: '', port: '5432', database: '' };

    if (config.productionDatabaseUrl && config.databaseUrl) {
      const prodIdentity = parseDatabaseIdentity(config.productionDatabaseUrl);
      if (
        dbIdentity.host === prodIdentity.host &&
        dbIdentity.port === prodIdentity.port &&
        dbIdentity.database === prodIdentity.database
      ) {
        throw new Error(
          `FATAL: APP_ENVIRONMENT=LOCAL refused startup because DATABASE_URL points to the production database (${prodIdentity.host}/${prodIdentity.database}).`,
        );
      }
    }

    if (config.productionDbHost && dbIdentity.host === config.productionDbHost) {
      if (!config.productionDbName || dbIdentity.database === config.productionDbName) {
        throw new Error(
          `FATAL: APP_ENVIRONMENT=LOCAL refused startup because DATABASE_URL host (${dbIdentity.host}) matches PRODUCTION_DB_HOST.`,
        );
      }
    }

    return dbIdentity;
  }

  if (config.isStaging) {
    if (tboEnv === 'PRODUCTION') {
      throw new Error(
        'FATAL: APP_ENVIRONMENT=STAGING cannot run with TBO_ENVIRONMENT=PRODUCTION.',
      );
    }
    if (liveTicketingEnabled) {
      throw new Error(
        'FATAL: TBO_LIVE_TICKETING_ENABLED must remain false when APP_ENVIRONMENT=STAGING. Use TBO_STAGING_DEMO_TICKETING_ENABLED=true instead.',
      );
    }
    if (!config.productionDatabaseUrl && !config.productionDbHost) {
      throw new Error(
        'FATAL: APP_ENVIRONMENT=STAGING requires PRODUCTION_DB_HOST or PRODUCTION_DATABASE_URL to enforce production database blocklist.',
      );
    }
    if (!config.expectedStagingDbHost || !config.expectedStagingDbName) {
      throw new Error(
        'FATAL: APP_ENVIRONMENT=STAGING requires EXPECTED_STAGING_DB_HOST and EXPECTED_STAGING_DB_NAME.',
      );
    }

    const dbIdentity = parseDatabaseIdentity(config.databaseUrl);

    if (
      dbIdentity.host !== config.expectedStagingDbHost ||
      dbIdentity.database !== config.expectedStagingDbName
    ) {
      throw new Error(
        `FATAL: APP_ENVIRONMENT=STAGING refused startup because DATABASE_URL (${dbIdentity.host}/${dbIdentity.database}) does not match expected staging database (${config.expectedStagingDbHost}/${config.expectedStagingDbName}).`,
      );
    }

    if (config.productionDatabaseUrl) {
      const prodIdentity = parseDatabaseIdentity(config.productionDatabaseUrl);
      if (
        dbIdentity.host === prodIdentity.host &&
        dbIdentity.port === prodIdentity.port &&
        dbIdentity.database === prodIdentity.database
      ) {
        throw new Error(
          `FATAL: APP_ENVIRONMENT=STAGING refused startup because DATABASE_URL points to the production database (${prodIdentity.host}/${prodIdentity.database}).`,
        );
      }
    }

    if (config.productionDbHost && dbIdentity.host === config.productionDbHost) {
      if (!config.productionDbName || dbIdentity.database === config.productionDbName) {
        throw new Error(
          `FATAL: APP_ENVIRONMENT=STAGING refused startup because DATABASE_URL host (${dbIdentity.host}) matches PRODUCTION_DB_HOST.`,
        );
      }
    }

    return dbIdentity;
  }

  if (config.isTest) {
    return config.databaseUrl
      ? parseDatabaseIdentity(config.databaseUrl)
      : { host: '', port: '5432', database: '' };
  }

  // PRODUCTION safeguards
  if (stagingDemoEnabled) {
    throw new Error(
      'FATAL: TBO_STAGING_DEMO_TICKETING_ENABLED cannot be true when APP_ENVIRONMENT=PRODUCTION.',
    );
  }
  if (stagingPostBookingEnabled) {
    throw new Error(
      'FATAL: TBO_STAGING_POST_BOOKING_ENABLED cannot be true when APP_ENVIRONMENT=PRODUCTION.',
    );
  }

  return config.databaseUrl
    ? parseDatabaseIdentity(config.databaseUrl)
    : { host: '', port: '5432', database: '' };
}

/**
 * Verify the connected PostgreSQL database's system_settings['app.environment'] marker.
 * - LOCAL fails closed if the connected database is explicitly marked 'PRODUCTION'.
 * - STAGING fails closed if the marker is missing or !== 'STAGING'.
 * - PRODUCTION fails closed if the marker is present and !== 'PRODUCTION' (preserving legacy prod DBs without the row).
 */
export async function verifyDatabaseEnvironmentMarker(
  prisma: { systemSetting?: { findUnique?: (args: any) => Promise<any> } },
  appEnvironment: AppEnvironment = resolveAppEnvironment(),
): Promise<{ verified: boolean; markerValue: string | null }> {
  if (appEnvironment === 'TEST') {
    return { verified: true, markerValue: null };
  }

  const findUnique = prisma?.systemSetting?.findUnique;
  if (typeof findUnique !== 'function') {
    if (appEnvironment === 'STAGING') {
      throw new Error(
        'FATAL: STAGING application refused startup because database identity cannot be verified (systemSetting unavailable).',
      );
    }
    return { verified: true, markerValue: null };
  }

  const setting = await findUnique({
    where: { key: APP_ENVIRONMENT_SETTING_KEY },
  });
  const markerValue =
    typeof setting?.value === 'string' ? setting.value.trim().toUpperCase() : null;

  if (appEnvironment === 'LOCAL') {
    if (markerValue === 'PRODUCTION') {
      throw new Error(
        `FATAL: LOCAL application refused startup — connected database marker "${APP_ENVIRONMENT_SETTING_KEY}" is "PRODUCTION".`,
      );
    }
    return { verified: true, markerValue };
  }

  if (appEnvironment === 'STAGING') {
    if (markerValue !== 'STAGING') {
      throw new Error(
        `FATAL: STAGING application refused startup — database marker "${APP_ENVIRONMENT_SETTING_KEY}" is ${markerValue ? `"${markerValue}"` : 'missing'} (expected "STAGING").`,
      );
    }
    return { verified: true, markerValue };
  }

  if (markerValue && markerValue !== 'PRODUCTION') {
    throw new Error(
      `FATAL: PRODUCTION application refused startup — database marker "${APP_ENVIRONMENT_SETTING_KEY}" is "${markerValue}" (expected "PRODUCTION").`,
    );
  }

  return { verified: true, markerValue };
}

/**
 * Reusable runtime guard for booking, wallet, and ledger services.
 * Ensures STAGING database isolation is verified before any financial mutation.
 */
export async function assertStagingDatabaseIsolation(
  prisma: any,
  tx?: any,
): Promise<void> {
  const envConfig = getAppEnvironmentConfig();
  if (!envConfig.isStaging) {
    return;
  }
  if (typeof prisma?.ensureDatabaseIsolation === 'function') {
    await prisma.ensureDatabaseIsolation();
    return;
  }
  validatePreConnectionIsolation(envConfig);
  await verifyDatabaseEnvironmentMarker(tx || prisma, 'STAGING');
}

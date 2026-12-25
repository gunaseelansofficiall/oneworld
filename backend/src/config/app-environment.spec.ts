import {
  resolveAppEnvironment,
  getAppEnvironmentConfig,
  parseDatabaseIdentity,
  validatePreConnectionIsolation,
  verifyDatabaseEnvironmentMarker,
} from './app-environment';
import {
  buildBullMqConnectionConfig,
  getBullMqQueuePrefix,
} from '../jobs/queue.constants';
import { StorageService } from '../modules/profile/storage.service';
import { TboClient } from '../integrations/tbo/tbo.client';
import { canExecuteTicketing, getTboConfig } from '../integrations/tbo/tbo.config';

describe('App Environment & Database Isolation Safeguards', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('explicitly distinguishes LOCAL, STAGING, PRODUCTION, and TEST independent of NODE_ENV', () => {
    delete process.env.APP_ENVIRONMENT;
    process.env.NODE_ENV = 'development';
    expect(resolveAppEnvironment()).toBe('LOCAL');

    process.env.APP_ENVIRONMENT = 'LOCAL';
    expect(resolveAppEnvironment()).toBe('LOCAL');

    process.env.NODE_ENV = 'production';
    process.env.APP_ENVIRONMENT = 'STAGING';
    expect(resolveAppEnvironment()).toBe('STAGING');

    process.env.NODE_ENV = 'development';
    process.env.APP_ENVIRONMENT = 'PRODUCTION';
    expect(resolveAppEnvironment()).toBe('PRODUCTION');

    delete process.env.APP_ENVIRONMENT;
    process.env.NODE_ENV = 'test';
    expect(resolveAppEnvironment()).toBe('TEST');

    process.env.APP_ENVIRONMENT = 'INVALID_ENV';
    expect(() => resolveAppEnvironment()).toThrow(/Invalid APP_ENVIRONMENT/);
  });

  it('allows LOCAL development with a single local PostgreSQL database while blocking production DB and live TBO Book/Ticket', async () => {
    delete process.env.PRODUCTION_DB_HOST;
    delete process.env.PRODUCTION_DATABASE_URL;
    delete process.env.EXPECTED_STAGING_DB_HOST;
    delete process.env.EXPECTED_STAGING_DB_NAME;
    process.env.NODE_ENV = 'development';
    process.env.APP_ENVIRONMENT = 'LOCAL';
    process.env.TBO_ENVIRONMENT = 'STAGING';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'false';
    process.env.TBO_STAGING_DEMO_TICKETING_ENABLED = 'true';
    process.env.DATABASE_URL = 'postgresql://postgres:password@localhost:5432/oneworld_local';

    expect(validatePreConnectionIsolation(getAppEnvironmentConfig())).toEqual({
      host: 'localhost',
      port: '5432',
      database: 'oneworld_local',
    });

    // Unmarked single local DB is allowed in LOCAL mode
    const localUnmarkedPrisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(localUnmarkedPrisma, 'LOCAL'),
    ).resolves.toEqual({ verified: true, markerValue: null });

    // Production-marked DB is still rejected in LOCAL mode
    const prodMarkedPrisma = {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue({ key: 'app.environment', value: 'PRODUCTION' }),
      },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(prodMarkedPrisma, 'LOCAL'),
    ).rejects.toThrow(/"PRODUCTION"/);

    // Live TBO ticketing and Book/Ticket HTTP calls are blocked in LOCAL mode
    expect(canExecuteTicketing(getTboConfig())).toBe(false);
    const tboClient = new TboClient({ logTransaction: jest.fn() } as any);
    await expect(
      tboClient.book({ traceId: 't1', resultIndex: 'OB1', passengers: [] }),
    ).rejects.toThrow(/blocked in LOCAL mode/);
    await expect(
      tboClient.ticket({ traceId: 't1', resultIndex: 'OB1', passengers: [] }),
    ).rejects.toThrow(/blocked in LOCAL mode/);
  });

  it('refuses STAGING startup when PRODUCTION_DB_HOST/URL or EXPECTED_STAGING_DB_* are missing or mismatched', () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENVIRONMENT = 'STAGING';
    process.env.TBO_ENVIRONMENT = 'STAGING';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'false';
    process.env.DATABASE_URL = 'postgresql://user:pass@staging-pg.internal:5432/oneworld_staging';

    delete process.env.PRODUCTION_DATABASE_URL;
    delete process.env.PRODUCTION_DB_HOST;
    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /requires PRODUCTION_DB_HOST or PRODUCTION_DATABASE_URL/,
    );

    process.env.PRODUCTION_DB_HOST = 'prod-pg.internal';
    delete process.env.EXPECTED_STAGING_DB_HOST;
    delete process.env.EXPECTED_STAGING_DB_NAME;
    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /requires EXPECTED_STAGING_DB_HOST and EXPECTED_STAGING_DB_NAME/,
    );

    process.env.EXPECTED_STAGING_DB_HOST = 'other-staging.internal';
    process.env.EXPECTED_STAGING_DB_NAME = 'oneworld_staging';
    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /does not match expected staging database/,
    );

    process.env.EXPECTED_STAGING_DB_HOST = 'staging-pg.internal';
    expect(validatePreConnectionIsolation(getAppEnvironmentConfig())).toEqual({
      host: 'staging-pg.internal',
      port: '5432',
      database: 'oneworld_staging',
    });
  });

  it('refuses STAGING startup when DATABASE_URL matches PRODUCTION_DATABASE_URL or PRODUCTION_DB_HOST', () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENVIRONMENT = 'STAGING';
    process.env.TBO_ENVIRONMENT = 'STAGING';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'false';
    process.env.EXPECTED_STAGING_DB_HOST = 'prod-pg.internal';
    process.env.EXPECTED_STAGING_DB_NAME = 'railway';
    process.env.DATABASE_URL = 'postgresql://user:pass@prod-pg.internal:5432/railway';
    process.env.PRODUCTION_DATABASE_URL = 'postgresql://other:secret@prod-pg.internal:5432/railway';

    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /points to the production database/,
    );

    delete process.env.PRODUCTION_DATABASE_URL;
    process.env.PRODUCTION_DB_HOST = 'prod-pg.internal';
    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /matches PRODUCTION_DB_HOST/,
    );
  });

  it('isolates BullMQ queue prefixes and Redis hosts in STAGING', () => {
    process.env.APP_ENVIRONMENT = 'STAGING';
    delete process.env.BULLMQ_KEY_PREFIX;
    expect(getBullMqQueuePrefix('pending-booking-reconciliation')).toBe(
      'bull-staging:{pending-booking-reconciliation}',
    );

    process.env.BULLMQ_KEY_PREFIX = 'bull';
    expect(() => getBullMqQueuePrefix('pending-booking-reconciliation')).toThrow(
      /cannot be "bull" in STAGING/,
    );

    process.env.REDIS_HOST = 'prod-redis.internal';
    process.env.PRODUCTION_REDIS_HOST = 'prod-redis.internal';
    expect(() => buildBullMqConnectionConfig()).toThrow(
      /matches PRODUCTION_REDIS_HOST/,
    );
  });

  it('requires staging S3_PREFIX in STAGING when STORAGE_DRIVER=s3', () => {
    process.env.APP_ENVIRONMENT = 'STAGING';
    process.env.STORAGE_DRIVER = 's3';
    process.env.S3_BUCKET_NAME = 'oneworld-assets';
    process.env.PRODUCTION_S3_BUCKET_NAME = 'oneworld-assets';
    process.env.S3_PREFIX = 'company-logos';

    expect(() => new StorageService({} as any)).toThrow(/cannot share PRODUCTION_S3_BUCKET_NAME/);

    process.env.S3_PREFIX = 'staging/company-logos';
    const stagingStorage = new StorageService({} as any);
    expect(() =>
      (stagingStorage as any).extractOwnerBusinessAccountId(
        'company-logos/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.png',
      ),
    ).toThrow(/STAGING cannot read or delete S3 objects outside its staging prefix/);
    expect(
      (stagingStorage as any).extractOwnerBusinessAccountId(
        'staging/company-logos/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.png',
      ),
    ).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('unconditionally blocks TboClient.book() and TboClient.ticket() in TEST mode', async () => {
    delete process.env.APP_ENVIRONMENT;
    process.env.NODE_ENV = 'test';
    process.env.TBO_ENVIRONMENT = 'PRODUCTION';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'true';

    const tboClient = new TboClient({ logTransaction: jest.fn() } as any);
    await expect(
      tboClient.book({ traceId: 't1', resultIndex: 'OB1', passengers: [] }),
    ).rejects.toThrow(/blocked in TEST mode/);
    await expect(
      tboClient.ticket({ traceId: 't1', resultIndex: 'OB1', passengers: [] }),
    ).rejects.toThrow(/blocked in TEST mode/);
  });

  it('refuses STAGING startup when TBO_ENVIRONMENT=PRODUCTION or TBO_LIVE_TICKETING_ENABLED=true', () => {
    process.env.APP_ENVIRONMENT = 'STAGING';
    process.env.DATABASE_URL = 'postgresql://user:pass@staging-pg.internal:5432/staging_db';

    process.env.TBO_ENVIRONMENT = 'PRODUCTION';
    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /cannot run with TBO_ENVIRONMENT=PRODUCTION/,
    );

    process.env.TBO_ENVIRONMENT = 'STAGING';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'true';
    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /TBO_LIVE_TICKETING_ENABLED must remain false/,
    );
  });

  it('refuses PRODUCTION startup when staging demo flags are enabled', () => {
    process.env.APP_ENVIRONMENT = 'PRODUCTION';
    process.env.DATABASE_URL = 'postgresql://user:pass@prod-pg.internal:5432/railway';
    process.env.TBO_STAGING_DEMO_TICKETING_ENABLED = 'true';

    expect(() => validatePreConnectionIsolation(getAppEnvironmentConfig())).toThrow(
      /TBO_STAGING_DEMO_TICKETING_ENABLED cannot be true/,
    );
  });

  it('fails closed in STAGING when database environment marker is missing or mismatched', async () => {
    const missingMarkerPrisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(missingMarkerPrisma, 'STAGING'),
    ).rejects.toThrow(/missing/);

    const prodMarkerPrisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue({ key: 'app.environment', value: 'PRODUCTION' }) },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(prodMarkerPrisma, 'STAGING'),
    ).rejects.toThrow(/"PRODUCTION"/);

    const stagingMarkerPrisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue({ key: 'app.environment', value: 'STAGING' }) },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(stagingMarkerPrisma, 'STAGING'),
    ).resolves.toEqual({ verified: true, markerValue: 'STAGING' });
  });

  it('rejects PRODUCTION startup if database marker is STAGING, while preserving legacy unmarked prod DBs', async () => {
    const stagingMarkerPrisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue({ key: 'app.environment', value: 'STAGING' }) },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(stagingMarkerPrisma, 'PRODUCTION'),
    ).rejects.toThrow(/mismatch|"STAGING"/);

    const unmarkedProdPrisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    await expect(
      verifyDatabaseEnvironmentMarker(unmarkedProdPrisma, 'PRODUCTION'),
    ).resolves.toEqual({ verified: true, markerValue: null });
  });

  it('parses database identity without exposing credentials', () => {
    const id = parseDatabaseIdentity('postgresql://secretUser:secretPass@Staging-Host.railway.app:6543/OneWorld_Staging?sslmode=require');
    expect(id).toEqual({
      host: 'staging-host.railway.app',
      port: '6543',
      database: 'oneworld_staging',
    });
  });
});

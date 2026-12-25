import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  getAppEnvironmentConfig,
  validatePreConnectionIsolation,
  verifyDatabaseEnvironmentMarker,
} from '../config/app-environment';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private isolationVerifiedForEnv: string | null = null;

  constructor() {
    super({
      log:
        process.env.NODE_ENV === 'development'
          ? [
              { emit: 'event', level: 'query' },
              { emit: 'stdout', level: 'info' },
              { emit: 'stdout', level: 'warn' },
              { emit: 'stdout', level: 'error' },
            ]
          : [{ emit: 'stdout', level: 'warn' }, { emit: 'stdout', level: 'error' }],
    });
  }

  async onModuleInit() {
    const envConfig = getAppEnvironmentConfig();
    validatePreConnectionIsolation(envConfig);

    await this.$connect();
    this.logger.log('Database connected successfully via Prisma.');

    try {
      const { markerValue } = await verifyDatabaseEnvironmentMarker(
        this,
        envConfig.appEnvironment,
      );
      if (envConfig.isProduction && !markerValue) {
        this.logger.warn(
          '[AppEnvironment] system_settings["app.environment"] is not set on this production database.',
        );
      }
      this.isolationVerifiedForEnv = envConfig.appEnvironment;
    } catch (error) {
      await this.$disconnect().catch(() => undefined);
      this.logger.error('Database environment isolation check failed:', error);
      throw error;
    }
  }

  /**
   * Ensure database isolation has been verified for the active APP_ENVIRONMENT
   * before any booking, wallet, or ledger operation proceeds.
   */
  async ensureDatabaseIsolation(): Promise<void> {
    const envConfig = getAppEnvironmentConfig();
    if (envConfig.isProduction) {
      return;
    }
    validatePreConnectionIsolation(envConfig);
    if (this.isolationVerifiedForEnv === envConfig.appEnvironment) {
      return;
    }
    await verifyDatabaseEnvironmentMarker(this, envConfig.appEnvironment);
    this.isolationVerifiedForEnv = envConfig.appEnvironment;
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('Database disconnected.');
  }
}

import {
  canExecutePostBooking,
  canExecuteTicketing,
  getTboConfig,
  getTboStatusLabels,
  validateTboStartupConfig,
} from './tbo.config';
import { AdminService } from '../../modules/admin/admin.service';
import { HealthController } from '../../health/health.controller';

describe('TBO Environment & Live Ticketing Status Separation', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const cases = [
    {
      name: 'STAGING with live ticketing disabled',
      tboEnvironment: 'STAGING',
      liveTicketingEnabled: 'false',
      nodeEnv: 'development',
      expectedEnv: 'STAGING',
      expectedLive: false,
      expectedEnvLabel: 'Staging / Certification',
      expectedTicketingLabel: 'Live Ticketing Disabled',
      expectedModeLabel: 'Staging / Certification | Live Ticketing Disabled',
    },
    {
      name: 'STAGING with demo ticketing enabled',
      tboEnvironment: 'STAGING',
      liveTicketingEnabled: 'false',
      stagingDemoTicketingEnabled: 'true',
      nodeEnv: 'production',
      expectedEnv: 'STAGING',
      expectedLive: false,
      expectedEnvLabel: 'Staging / Certification',
      expectedTicketingLabel: 'Staging Demo Ticketing Enabled',
      expectedModeLabel: 'Staging / Certification | Staging Demo Ticketing Enabled',
    },
    {
      name: 'PRODUCTION with live ticketing disabled (dark launch)',
      tboEnvironment: 'PRODUCTION',
      liveTicketingEnabled: 'false',
      nodeEnv: 'production',
      expectedEnv: 'PRODUCTION',
      expectedLive: false,
      expectedEnvLabel: 'Production Environment',
      expectedTicketingLabel: 'Live Ticketing Disabled',
      expectedModeLabel: 'PRODUCTION ENVIRONMENT | LIVE TICKETING DISABLED',
    },
    {
      name: 'PRODUCTION with live ticketing enabled',
      tboEnvironment: 'PRODUCTION',
      liveTicketingEnabled: 'true',
      nodeEnv: 'production',
      expectedEnv: 'PRODUCTION',
      expectedLive: true,
      expectedEnvLabel: 'Production Environment',
      expectedTicketingLabel: 'Live Ticketing Enabled',
      expectedModeLabel: 'PRODUCTION ENVIRONMENT | LIVE TICKETING ENABLED',
    },
  ];

  it.each(cases)(
    'returns consistent separated status across tbo.config, AdminService, and HealthController for $name',
    async ({
      tboEnvironment,
      liveTicketingEnabled,
      stagingDemoTicketingEnabled,
      nodeEnv,
      expectedEnv,
      expectedLive,
      expectedEnvLabel,
      expectedTicketingLabel,
      expectedModeLabel,
    }: any) => {
      process.env.TBO_ENVIRONMENT = tboEnvironment;
      process.env.TBO_LIVE_TICKETING_ENABLED = liveTicketingEnabled;
      process.env.TBO_STAGING_DEMO_TICKETING_ENABLED = stagingDemoTicketingEnabled || 'false';
      process.env.NODE_ENV = nodeEnv;
      process.env.TBO_PASSWORD = 'super_secret_should_never_leak';

      const config = getTboConfig();
      const labels = getTboStatusLabels(config);

      expect(config.environment).toBe(expectedEnv);
      expect(config.liveTicketingEnabled).toBe(expectedLive);
      expect(labels.environmentLabel).toBe(expectedEnvLabel);
      expect(labels.ticketingLabel).toBe(expectedTicketingLabel);
      expect(labels.modeLabel).toBe(expectedModeLabel);

      // Verify AdminService.getSystemTicketingMode() matches & exposes no secrets
      const adminService = new AdminService({} as any);
      const adminMode = adminService.getSystemTicketingMode();
      expect(adminMode.tboEnvironment).toBe(expectedEnv);
      expect(adminMode.liveTicketingEnabled).toBe(expectedLive);
      expect(adminMode.environmentLabel).toBe(expectedEnvLabel);
      expect(adminMode.ticketingLabel).toBe(expectedTicketingLabel);
      expect(adminMode.modeLabel).toBe(expectedModeLabel);
      expect(JSON.stringify(adminMode)).not.toContain('super_secret_should_never_leak');

      // Verify HealthController.getReadiness() matches & exposes no secrets
      const mockPrisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
      const healthController = new HealthController(mockPrisma as any);
      let capturedStatus = 0;
      let capturedPayload: any = null;
      const mockReply = {
        status: (code: number) => {
          capturedStatus = code;
          return {
            send: (payload: any) => {
              capturedPayload = payload;
              return payload;
            },
          };
        },
      };

      await healthController.getReadiness(mockReply as any);
      expect(capturedStatus).toBe(200);
      expect(capturedPayload.tboEnvironment).toBe(expectedEnv);
      expect(capturedPayload.liveTicketingEnabled).toBe(expectedLive);
      expect(capturedPayload.environmentLabel).toBe(expectedEnvLabel);
      expect(capturedPayload.ticketingLabel).toBe(expectedTicketingLabel);
      expect(capturedPayload.ticketingMode).toBe(expectedModeLabel);
      expect(JSON.stringify(capturedPayload)).not.toContain('super_secret_should_never_leak');
    },
  );

  it('keeps explicit TBO_ENVIRONMENT=STAGING with TBO_STAGING_DEMO_TICKETING_ENABLED=true even when NODE_ENV=production', () => {
    delete process.env.APP_ENVIRONMENT;
    process.env.NODE_ENV = 'production';
    process.env.TBO_ENVIRONMENT = 'STAGING';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'false';
    process.env.TBO_STAGING_DEMO_TICKETING_ENABLED = 'true';
    process.env.TBO_DEMO_BUSINESS_ACCOUNT_CODE = 'DEMO-STAGING-01';
    process.env.TBO_AUTH_URL = 'http://sharedapi.tektravels.com/SharedData.svc/rest/Authenticate';
    process.env.TBO_AIR_URL = 'http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest/';
    process.env.TBO_CLIENT_ID = 'ApiIntegrationNew';
    process.env.TBO_USER_NAME = 'OneworldMaa';
    process.env.TBO_PASSWORD = 'valid_staging_password';
    process.env.TBO_END_USER_IP = '127.0.0.1';

    const config = getTboConfig();
    expect(config.environment).toBe('STAGING');
    expect(config.liveTicketingEnabled).toBe(false);
    expect(config.stagingDemoTicketingEnabled).toBe(true);
    expect(canExecuteTicketing(config)).toBe(true);
    expect(canExecutePostBooking(config)).toBe(false);
    expect(config.authUrl).toBe('http://sharedapi.tektravels.com/SharedData.svc/rest/Authenticate');
    expect(config.airUrl).toBe('http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest/');

    const validation = validateTboStartupConfig(config);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it('rejects TBO_LIVE_TICKETING_ENABLED=true in STAGING and requires TBO_DEMO_BUSINESS_ACCOUNT_CODE for staging demo', () => {
    process.env.NODE_ENV = 'production';
    process.env.TBO_ENVIRONMENT = 'STAGING';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'true';
    process.env.TBO_STAGING_DEMO_TICKETING_ENABLED = 'true';
    process.env.TBO_DEMO_BUSINESS_ACCOUNT_CODE = '';
    process.env.TBO_PASSWORD = 'valid_staging_password';

    const validation = validateTboStartupConfig(getTboConfig());
    expect(validation.valid).toBe(false);
    expect(validation.errors).toEqual(
      expect.arrayContaining([
        'TBO_LIVE_TICKETING_ENABLED must remain false in STAGING. Use TBO_STAGING_DEMO_TICKETING_ENABLED=true for staging demo ticketing.',
        'TBO_DEMO_BUSINESS_ACCOUNT_CODE is required when TBO_STAGING_DEMO_TICKETING_ENABLED=true.',
      ]),
    );
  });

  it('keeps production cancellation/flight-change disabled unless TBO_POST_BOOKING_ENABLED=true', () => {
    process.env.TBO_ENVIRONMENT = 'PRODUCTION';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'true';
    process.env.TBO_POST_BOOKING_ENABLED = 'false';
    expect(canExecutePostBooking(getTboConfig())).toBe(false);

    process.env.TBO_POST_BOOKING_ENABLED = 'true';
    expect(canExecutePostBooking(getTboConfig())).toBe(true);
  });

  it('enforces strict HTTPS and non-localhost IP validation when TBO_ENVIRONMENT=PRODUCTION', () => {
    process.env.NODE_ENV = 'development';
    process.env.TBO_ENVIRONMENT = 'PRODUCTION';
    process.env.TBO_LIVE_TICKETING_ENABLED = 'true';
    process.env.TBO_AUTH_URL = 'http://sharedapi.tektravels.com/SharedData.svc/rest/Authenticate';
    process.env.TBO_AIR_URL = 'http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest/';
    process.env.TBO_CLIENT_ID = 'ProdClient';
    process.env.TBO_USER_NAME = 'ProdUser';
    process.env.TBO_PASSWORD = 'valid_prod_password';
    process.env.TBO_END_USER_IP = '127.0.0.1';

    const config = getTboConfig();
    expect(config.environment).toBe('PRODUCTION');

    const validation = validateTboStartupConfig(config);
    expect(validation.valid).toBe(false);
    expect(validation.errors).toEqual(
      expect.arrayContaining([
        'TBO_AUTH_URL must use HTTPS in production when live ticketing is enabled.',
        'TBO_AIR_URL must use HTTPS in production when live ticketing is enabled.',
        'Staging HTTP TBO endpoint fallback is not allowed in production.',
        'TBO_END_USER_IP cannot be localhost/127.0.0.1 in production mode; configure whitelisted static egress IP.',
      ]),
    );
  });
});

import * as dotenv from 'dotenv';
import * as path from 'path';

// Load local .env only if environment variables are not already injected by Railway/runtime
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { TboClient } from '../src/integrations/tbo/tbo.client';
import { TboLoggerService } from '../src/integrations/tbo/tbo-logger.service';

function sanitizeErrorMessage(raw: unknown): string {
  const text = String(raw || 'Unknown authentication error');
  return text
    .replace(/TokenId["':=\s]+[^\s,"'}]+/gi, 'TokenId=[REDACTED]')
    .replace(/Password["':=\s]+[^\s,"'}]+/gi, 'Password=[REDACTED]')
    .replace(/UserName["':=\s]+[^\s,"'}]+/gi, 'UserName=[REDACTED]')
    .replace(/ClientId["':=\s]+[^\s,"'}]+/gi, 'ClientId=[REDACTED]');
}

async function runTboStagingAuthDiagnostic() {
  const tboLogger = new TboLoggerService();
  const tboClient = new TboClient(tboLogger);
  const status = tboClient.getStatus();

  if (status.environment !== 'STAGING') {
    console.log(
      JSON.stringify(
        {
          authenticated: false,
          tboEnvironment: status.environment,
          httpStatus: null,
          errorMessage: 'Aborted: diagnostic is strictly restricted to STAGING.',
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  try {
    await tboClient.authenticate(true);
    console.log(
      JSON.stringify(
        {
          authenticated: true,
          tboEnvironment: status.environment,
          httpStatus: 200,
          errorMessage: null,
        },
        null,
        2,
      ),
    );
  } catch (error: any) {
    const httpStatus = Number(error?.response?.status) || 500;
    const rawMsg =
      error?.response?.data?.Error?.ErrorMessage ||
      error?.message ||
      'TBO authentication failed';

    console.log(
      JSON.stringify(
        {
          authenticated: false,
          tboEnvironment: status.environment,
          httpStatus,
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

runTboStagingAuthDiagnostic();

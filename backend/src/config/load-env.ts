import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

let envLoadedOnce = false;

export interface LoadBackendEnvOptions {
  /** Explicit env file path (primarily for deterministic unit testing). */
  envPath?: string;
  /** Bypass single-run guard (primarily for unit testing). */
  force?: boolean;
}

export interface LoadBackendEnvResult {
  loaded: boolean;
  skippedReason?: 'ALREADY_LOADED' | 'TEST_ENV' | 'FILE_NOT_FOUND';
  filePath?: string;
  keysLoaded: number;
}

/**
 * Load backend/.env once BEFORE Prisma initialization, runtime secret resolution,
 * and database/Redis isolation checks.
 * - Never overwrites externally injected environment variables (override: false).
 * - Never loads files outside the backend directory when using default path resolution.
 * - Skips automatic loading in TEST mode so Jest tests stay deterministic.
 * - Never logs or returns secret values.
 */
export function loadBackendEnv(options?: LoadBackendEnvOptions): LoadBackendEnvResult {
  if (envLoadedOnce && !options?.force) {
    return { loaded: false, skippedReason: 'ALREADY_LOADED', keysLoaded: 0 };
  }

  const rawAppEnv = (process.env.APP_ENVIRONMENT || '').trim().toUpperCase();
  if (!options?.envPath && (process.env.NODE_ENV === 'test' || rawAppEnv === 'TEST')) {
    return { loaded: false, skippedReason: 'TEST_ENV', keysLoaded: 0 };
  }

  const candidates = options?.envPath
    ? [options.envPath]
    : [
        path.resolve(__dirname, '..', '..', '.env'),
        path.resolve(process.cwd(), '.env'),
      ];

  const resolvedPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!resolvedPath) {
    return { loaded: false, skippedReason: 'FILE_NOT_FOUND', keysLoaded: 0 };
  }

  const parsed = dotenv.config({
    path: resolvedPath,
    override: false,
  });

  if (!options?.force) {
    envLoadedOnce = true;
  }

  if (parsed.error) {
    throw new Error(`Failed to load environment file ${resolvedPath}: ${parsed.error.message}`);
  }

  return {
    loaded: true,
    filePath: resolvedPath,
    keysLoaded: parsed.parsed ? Object.keys(parsed.parsed).length : 0,
  };
}

export function resetBackendEnvLoaderForTesting(): void {
  envLoadedOnce = false;
}

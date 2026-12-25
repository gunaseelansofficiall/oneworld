import { Injectable, Logger, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../../database/prisma.service';

export interface TboLogEntry {
  environment: string;
  agencyCode: string;
  apiUsername: string;
  method: string;
  endpoint?: string;
  bookingId?: string | null;
  bookingReference?: string | null;
  retryCount?: number;
  timestamp: string;
  responseTimestamp?: string;
  traceId?: string | null;
  requestId: string;
  status: 'SUCCESS' | 'FAILED';
  httpStatus: number;
  providerResponseStatus?: number | null;
  providerErrorCode?: number | string | null;
  durationMs: number;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  error?: {
    errorCode?: number | string;
    errorMessage?: string;
  } | null;
}

const MAX_DB_PAYLOAD_BYTES = 32_768;

@Injectable()
export class TboLoggerService {
  private readonly logger = new Logger(TboLoggerService.name);
  private readonly baseArtifactsDir: string;

  constructor(@Optional() private readonly prisma?: PrismaService) {
    this.baseArtifactsDir = this.resolveBaseArtifactsDir();
    this.ensureDirectories();
  }

  private resolveBaseArtifactsDir(): string {
    const configured = process.env.TBO_ARTIFACTS_DIR?.trim();
    if (configured) {
      return path.resolve(configured);
    }
    const repoArtifactsDir = path.resolve(process.cwd(), '../artifacts/tbo');
    if (fs.existsSync(path.resolve(process.cwd(), '../artifacts'))) {
      return repoArtifactsDir;
    }
    return path.resolve(process.cwd(), 'storage', 'tbo-artifacts');
  }

  private ensureDirectories() {
    const dirs = [
      this.baseArtifactsDir,
      path.join(this.baseArtifactsDir, 'sample-verification'),
      path.join(this.baseArtifactsDir, 'certification'),
      path.join(this.baseArtifactsDir, 'errors'),
      path.join(this.baseArtifactsDir, 'redacted-logs'),
      path.join(this.baseArtifactsDir, 'reports'),
    ];

    for (const dir of dirs) {
      try {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      } catch (err: any) {
        this.logger.warn(
          `Unable to create TBO artifacts directory "${dir}": ${err?.message || err}`,
        );
      }
    }
  }

  /**
   * Deep sanitize object to redact passwords, tokens, and mask sensitive passenger PII & tax IDs
   */
  sanitize<T>(data: T): T {
    if (!data || typeof data !== 'object') {
      return data;
    }

    if (Array.isArray(data)) {
      return data.map((item) => this.sanitize(item)) as unknown as T;
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey.includes('password') ||
        lowerKey.includes('secret') ||
        lowerKey === 'tokenid' ||
        lowerKey.includes('creditcard') ||
        lowerKey.includes('cvv')
      ) {
        sanitized[key] = '[REDACTED_SECRET]';
      } else if (
        (lowerKey.includes('passportno') || lowerKey === 'pan' || lowerKey === 'gstnumber') &&
        typeof value === 'string' &&
        value.length > 3
      ) {
        sanitized[key] = `${value.slice(0, 2)}***${value.slice(-2)}`;
      } else if (lowerKey === 'email' || lowerKey === 'gstcompanyemail') {
        if (typeof value === 'string' && value.includes('@')) {
          const [local, domain] = value.split('@');
          sanitized[key] = `${local.slice(0, 2)}***@${domain}`;
        } else {
          sanitized[key] = value;
        }
      } else if (
        (lowerKey === 'contactno' || lowerKey === 'gstcompanycontactnumber' || lowerKey === 'phone') &&
        typeof value === 'string' &&
        value.length >= 6
      ) {
        sanitized[key] = `***${value.slice(-4)}`;
      } else if (lowerKey === 'dateofbirth' && typeof value === 'string' && value.length >= 4) {
        sanitized[key] = `${value.slice(0, 4)}-**-**`;
      } else if (typeof value === 'object' && value !== null) {
        sanitized[key] = this.sanitize(value);
      } else {
        sanitized[key] = value;
      }
    }

    return sanitized as T;
  }

  private boundPayloadForDb(payload: Record<string, unknown>): Record<string, unknown> {
    try {
      const json = JSON.stringify(payload);
      if (json.length <= MAX_DB_PAYLOAD_BYTES) {
        return payload;
      }
      return {
        _truncated: true,
        _originalBytes: json.length,
        preview: json.slice(0, MAX_DB_PAYLOAD_BYTES - 256),
      };
    } catch {
      return { _unserializable: true };
    }
  }

  private persistProviderLogToDb(sanitizedEntry: TboLogEntry): void {
    const dbCreate = (this.prisma as any)?.bookingProviderLog?.create;
    if (typeof dbCreate !== 'function') {
      return;
    }

    const requestPayloadMasked = this.boundPayloadForDb({
      traceId: sanitizedEntry.traceId || null,
      requestId: sanitizedEntry.requestId,
      bookingReference: sanitizedEntry.bookingReference || null,
      retryCount: sanitizedEntry.retryCount || 0,
      timestamp: sanitizedEntry.timestamp,
      payload: sanitizedEntry.request,
    });

    const responsePayloadMasked = this.boundPayloadForDb({
      status: sanitizedEntry.status,
      providerResponseStatus: sanitizedEntry.providerResponseStatus ?? null,
      providerErrorCode: sanitizedEntry.providerErrorCode ?? sanitizedEntry.error?.errorCode ?? null,
      errorMessage: sanitizedEntry.error?.errorMessage || null,
      responseTimestamp: sanitizedEntry.responseTimestamp || new Date().toISOString(),
      payload: sanitizedEntry.response,
    });

    void Promise.resolve(
      dbCreate({
        data: {
          bookingId: sanitizedEntry.bookingId || null,
          operation: `TBO_${sanitizedEntry.method.toUpperCase()}`,
          endpoint: sanitizedEntry.endpoint || sanitizedEntry.method,
          requestPayloadMasked: requestPayloadMasked as any,
          responsePayloadMasked: responsePayloadMasked as any,
          statusCode: sanitizedEntry.httpStatus,
          durationMs: sanitizedEntry.durationMs,
        },
      }),
    ).catch((err: any) => {
      this.logger.warn(
        `Failed to persist BookingProviderLog for ${sanitizedEntry.method}: ${err?.message || err}`,
      );
    });
  }

  /**
   * Log a TBO API interaction to PostgreSQL (BookingProviderLog) and local JSON evidence file
   */
  logTransaction(
    category: 'sample-verification' | 'certification' | 'redacted-logs' | 'errors',
    entry: TboLogEntry,
  ): string {
    this.ensureDirectories();

    const sanitizedEntry: TboLogEntry = {
      ...entry,
      responseTimestamp: entry.responseTimestamp || new Date().toISOString(),
      request: this.sanitize(entry.request),
      response: this.sanitize(entry.response),
    };

    // Persist sanitized structured log to PostgreSQL BookingProviderLog (non-blocking, failure-isolated)
    this.persistProviderLogToDb(sanitizedEntry);

    const fileName = `${entry.timestamp.replace(/[:.]/g, '-')}_${entry.method}_${entry.requestId.slice(0, 8)}.json`;
    const targetDir = path.join(this.baseArtifactsDir, category);
    const filePath = path.join(targetDir, fileName);

    const payload = JSON.stringify(sanitizedEntry, null, 2);
    void fs.promises.writeFile(filePath, payload, 'utf-8').catch((err) => {
      this.logger.warn(`Failed to write TBO log artifact ${filePath}: ${err.message}`);
    });

    // Also write a copy to general redacted-logs
    if (category !== 'redacted-logs') {
      const redactedPath = path.join(this.baseArtifactsDir, 'redacted-logs', fileName);
      void fs.promises.writeFile(redactedPath, payload, 'utf-8').catch((err) => {
        this.logger.warn(`Failed to write TBO redacted log ${redactedPath}: ${err.message}`);
      });
    }

    this.logger.log(`TBO [${entry.method}] ${entry.status} (${entry.durationMs}ms) logged to ${category}/${fileName}`);
    return filePath;
  }
}

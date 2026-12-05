import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Injectable } from '@nestjs/common';
import { AuditLogger, auditPath } from './audit-logger';
import { REQUEST_ID_HEADER, requestIdFrom } from './request-id';

/** What the audit line will say about one request; the pipeline fills it in as it learns more. */
export interface AuditRecord {
  readonly requestId: string;
  /** Names only, never a token. Null until the caller is authenticated. */
  caller: string | null;
  provider: string | null;
  /** The code the gateway itself set, so a provider cannot forge it in the audit log. */
  egressError: string | null;
}

/** Request id and the one audit line per request. */
@Injectable()
export class AuditService {
  constructor(private readonly logger: AuditLogger) {}

  /**
   * Resolves the request id, echoes it on the response, and arranges for one
   * audit line when the response finishes or the connection closes first.
   */
  start(req: IncomingMessage & { originalUrl?: string }, res: ServerResponse): AuditRecord {
    const started = performance.now();
    const ts = new Date().toISOString();
    const method = req.method ?? 'GET';
    const path = auditPath(req.originalUrl ?? req.url ?? '/');
    const record: AuditRecord = {
      requestId: requestIdFrom(req.headers[REQUEST_ID_HEADER]),
      caller: null,
      provider: null,
      egressError: null,
    };
    // Set now so gateway errors carry it; provider responses get it in proxyRes.
    res.setHeader(REQUEST_ID_HEADER, record.requestId);

    let logged = false;
    const log = () => {
      if (logged) return;
      logged = true;
      this.logger.log({
        ts,
        requestId: record.requestId,
        caller: record.caller,
        provider: record.provider,
        method,
        path,
        status: res.headersSent ? res.statusCode : null,
        durationMs: Math.round(performance.now() - started),
        egressError: record.egressError,
        aborted: !res.writableFinished,
      });
    };
    res.once('finish', log);
    res.once('close', log);
    return record;
  }
}

import { Injectable } from '@nestjs/common';

/**
 * One line per proxied request. Holds no tokens, keys, header values, query
 * strings or bodies: only names the registry already holds and request
 * metadata.
 */
export interface AuditEntry {
  /** ISO 8601. */
  ts: string;
  requestId: string;
  /** Null until the caller is authenticated. */
  caller: string | null;
  /** A registry provider name; null when the request named no known provider. */
  provider: string | null;
  method: string;
  /** Request path without the query string, at most MAX_AUDIT_PATH_LENGTH chars. */
  path: string;
  /** Null when the client went away before any response was sent. */
  status: number | null;
  durationMs: number;
  /** The x-egress-error code the gateway set, or null. */
  egressError: string | null;
  /** The response closed before it finished (client abort or cut stream). */
  aborted: boolean;
}

export const MAX_AUDIT_PATH_LENGTH = 512;

/** The path part of a request URL, without the query, capped in length. */
export function auditPath(url: string): string {
  const queryStart = url.indexOf('?');
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  return path.slice(0, MAX_AUDIT_PATH_LENGTH);
}

/** Writes audit entries as JSON lines. Swap `sink` to send them elsewhere (or capture in tests). */
@Injectable()
export class AuditLogger {
  sink: (line: string) => void = (line) => {
    process.stdout.write(line);
  };

  log(entry: AuditEntry): void {
    // Copied field by field: a fixed key order, and nothing extra can slip in.
    const line: AuditEntry = {
      ts: entry.ts,
      requestId: entry.requestId,
      caller: entry.caller,
      provider: entry.provider,
      method: entry.method,
      path: entry.path,
      status: entry.status,
      durationMs: entry.durationMs,
      egressError: entry.egressError,
      aborted: entry.aborted,
    };
    // JSON.stringify escapes control characters, so a path cannot forge a second line.
    this.sink(`${JSON.stringify(line)}\n`);
  }
}

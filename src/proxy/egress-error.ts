import type { ServerResponse } from 'node:http';

/**
 * Errors the gateway itself produces. They carry an `x-egress-error`
 * header so callers can tell them apart from errors returned by the
 * provider, which pass through unchanged.
 */
export type EgressErrorCode =
  | 'shutting_down'
  | 'unauthenticated'
  | 'rate_limited'
  | 'caller_not_allowed'
  | 'path_not_allowed'
  | 'method_not_allowed'
  | 'unknown_provider'
  | 'invalid_path'
  | 'key_unavailable'
  | 'upstream_circuit_open'
  | 'upstream_blocked'
  | 'upstream_timeout'
  | 'upstream_unreachable';

export const EGRESS_ERROR_HEADER = 'x-egress-error';

export function sendEgressError(
  res: ServerResponse,
  status: number,
  code: EgressErrorCode,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) {
    // Mid-stream failure: the status line is gone, so cut the connection
    // rather than append an error to a half-sent provider response.
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(status, {
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
    // Stop browsers sniffing the JSON body as HTML.
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    [EGRESS_ERROR_HEADER]: code,
  });
  res.end(body);
}

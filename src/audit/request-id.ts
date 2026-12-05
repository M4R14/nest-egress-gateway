import { randomUUID } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';

/** Short and plain, so a caller-chosen id cannot break a log line or a header. */
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The caller's x-request-id when it is safe to reuse, otherwise a new UUID.
 * Repeated headers arrive joined with ", ", which fails the check on purpose.
 */
export function requestIdFrom(
  header: string | string[] | undefined,
  generate: () => string = randomUUID,
): string {
  return typeof header === 'string' && VALID_REQUEST_ID.test(header) ? header : generate();
}

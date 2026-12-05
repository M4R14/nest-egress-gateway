import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { CallerConfig } from '../registry/provider-config';
import type { Caller, CallerAuth } from './caller-auth';

export const TOKEN_HEADER = 'x-egress-token';

const BEARER = /^Bearer +(\S+)$/i;

/**
 * The gateway token a request presents, from `Authorization: Bearer <token>`
 * or `x-egress-token: <token>`. An Authorization header that is not a
 * Bearer token counts as absent, so a client may send another scheme there
 * and its gateway token in x-egress-token. Two different tokens are refused
 * rather than guessing which one was meant.
 */
export function presentedToken(headers: IncomingHttpHeaders): string | undefined {
  const bearer = headers.authorization?.match(BEARER)?.[1];
  const header = headers[TOKEN_HEADER];
  const fromHeader = typeof header === 'string' && header !== '' ? header : undefined;
  if (bearer !== undefined && fromHeader !== undefined && bearer !== fromHeader) return undefined;
  return bearer ?? fromHeader;
}

/**
 * Static tokens per calling service; the registry holds only SHA-256 hashes.
 * A caller may have several active hashes, so an old and a new token work
 * side by side while a token is rotated.
 */
export class StaticTokenCallerAuth implements CallerAuth {
  /** One entry per hash, so a caller with two active tokens appears twice. */
  private readonly callers: readonly { caller: Caller; hash: Buffer }[];

  constructor(callers: ReadonlyMap<string, CallerConfig>) {
    this.callers = [...callers.values()].flatMap((c) =>
      c.tokenSha256.map((hash) => ({ caller: { name: c.name }, hash: Buffer.from(hash, 'hex') })),
    );
  }

  authenticate(headers: IncomingHttpHeaders): Caller | undefined {
    const token = presentedToken(headers);
    if (token === undefined) return undefined;
    const digest = createHash('sha256').update(token, 'utf8').digest();
    // A Map keyed by hash would also be safe, since timing on the hash of a
    // high-entropy token reveals nothing usable. Comparing every entry in
    // constant time, without an early exit, is just as cheap for a handful
    // of hashes (at most 5 per caller) and needs no argument. Both sides are 32-byte digests, so
    // timingSafeEqual never throws on a length mismatch.
    let found: Caller | undefined;
    for (const { caller, hash } of this.callers) {
      if (timingSafeEqual(hash, digest)) found = caller;
    }
    return found;
  }
}

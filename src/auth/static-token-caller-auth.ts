import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { type CallerConfig, DEFAULT_CALLER_TOKEN_HEADERS } from '../registry/provider-config';
import type { Caller, CallerAuth } from './caller-auth';

const BEARER = /^Bearer +(\S+)$/i;

/**
 * The gateway token a request presents, read from the listed headers (names
 * in lower case). `authorization` is read as `Bearer <token>`; any other
 * header carries the raw token. An Authorization header that is not a Bearer
 * token counts as absent, so a client may send another scheme there and its
 * gateway token elsewhere, and an empty value counts as absent. Two
 * different tokens are refused rather than guessing which one was meant.
 */
export function presentedToken(
  headers: IncomingHttpHeaders,
  tokenHeaders: readonly string[] = DEFAULT_CALLER_TOKEN_HEADERS,
): string | undefined {
  let token: string | undefined;
  for (const name of tokenHeaders) {
    const value = headers[name];
    if (typeof value !== 'string') continue;
    const candidate = name === 'authorization' ? value.match(BEARER)?.[1] : value;
    if (candidate === undefined || candidate === '') continue;
    if (token !== undefined && token !== candidate) return undefined;
    token = candidate;
  }
  return token;
}

/**
 * Static tokens per calling service; the registry holds only SHA-256 hashes.
 * A caller may have several active hashes, so an old and a new token work
 * side by side while a token is rotated.
 */
export class StaticTokenCallerAuth implements CallerAuth {
  /** One entry per hash, so a caller with two active tokens appears twice. */
  private readonly callers: readonly { caller: Caller; hash: Buffer }[];

  constructor(
    callers: ReadonlyMap<string, CallerConfig>,
    /** Where a token may arrive; from the registry's `gateway.callerTokenHeaders`. */
    private readonly tokenHeaders: readonly string[] = DEFAULT_CALLER_TOKEN_HEADERS,
  ) {
    this.callers = [...callers.values()].flatMap((c) =>
      c.tokenSha256.map((hash) => ({ caller: { name: c.name }, hash: Buffer.from(hash, 'hex') })),
    );
  }

  authenticate(headers: IncomingHttpHeaders): Caller | undefined {
    const token = presentedToken(headers, this.tokenHeaders);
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

import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from 'node:dns';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { LookupFunction } from 'node:net';
import { blockedAddressReason } from './ip-policy';

export const UPSTREAM_BLOCKED_CODE = 'EGRESS_UPSTREAM_BLOCKED';

/** A connection refused by the IP policy. The message holds the reason only, never the URL. */
export class UpstreamBlockedError extends Error {
  override name = 'UpstreamBlockedError';
  readonly code = UPSTREAM_BLOCKED_CODE;
}

export function isUpstreamBlocked(err: unknown): err is UpstreamBlockedError {
  return (err as { code?: unknown } | null)?.code === UPSTREAM_BLOCKED_CODE;
}

export type ResolveAll = (
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const resolveAll: ResolveAll = (hostname, options, callback) =>
  dnsLookup(hostname, options, callback);

/**
 * A `lookup` for http.Agent that checks every address a hostname resolves
 * to, at connect time. Checking on each connection (not once at startup)
 * means DNS rebinding cannot swap in a blocked address later. All addresses
 * are fetched, and one blocked address blocks the host, because Node may
 * try any of them (autoSelectFamily).
 *
 * Node skips `lookup` for IP literals; the registry loader checks those.
 */
export function guardedLookup(
  allowPrivateNetwork: boolean,
  resolve: ResolveAll = resolveAll,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '');
        return;
      }
      for (const { address } of addresses) {
        const reason = blockedAddressReason(address, allowPrivateNetwork);
        if (reason !== undefined) {
          callback(new UpstreamBlockedError(`resolved to ${reason}`), '');
          return;
        }
      }
      if (addresses.length === 0) {
        const notFound: NodeJS.ErrnoException = new Error('no addresses found');
        notFound.code = 'ENOTFOUND';
        callback(notFound, '');
        return;
      }
      // Node asks for either shape, depending on autoSelectFamily.
      if (options?.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** One agent per provider, so each one carries that provider's IP policy. */
export function createUpstreamAgent(upstream: URL, allowPrivateNetwork: boolean): HttpAgent {
  const options = { keepAlive: true, lookup: guardedLookup(allowPrivateNetwork) };
  return upstream.protocol === 'https:' ? new HttpsAgent(options) : new HttpAgent(options);
}

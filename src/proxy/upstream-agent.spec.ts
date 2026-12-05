import type { LookupAddress } from 'node:dns';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { LookupFunction } from 'node:net';
import {
  createUpstreamAgent,
  guardedLookup,
  isUpstreamBlocked,
  type ResolveAll,
  UpstreamBlockedError,
} from './upstream-agent';

type Result = { err: NodeJS.ErrnoException | null; address: unknown; family?: number };

/** A resolver that answers with fixed addresses and records what it was asked. */
function fakeResolve(addresses: LookupAddress[], err: NodeJS.ErrnoException | null = null) {
  const calls: { hostname: string; options: object }[] = [];
  const resolve: ResolveAll = (hostname, options, callback) => {
    calls.push({ hostname, options });
    callback(err, addresses);
  };
  return { resolve, calls };
}

function run(lookup: LookupFunction, options: { all?: boolean; family?: number }) {
  return new Promise<Result>((done) =>
    lookup('api.example.com', options, (err, address, family) => done({ err, address, family })),
  );
}

const v4 = (address: string): LookupAddress => ({ address, family: 4 });
const v6 = (address: string): LookupAddress => ({ address, family: 6 });

describe('guardedLookup', () => {
  it('always resolves every address and passes the hostname and options on', async () => {
    const { resolve, calls } = fakeResolve([v4('93.184.216.34')]);
    await run(guardedLookup(false, resolve), { family: 4 });
    expect(calls).toEqual([{ hostname: 'api.example.com', options: { family: 4, all: true } }]);
  });

  it('answers in the single-address shape when all is not set', async () => {
    const { resolve } = fakeResolve([v6('2606:4700::1'), v4('93.184.216.34')]);
    const result = await run(guardedLookup(false, resolve), {});
    expect(result).toEqual({ err: null, address: '2606:4700::1', family: 6 });
  });

  it('answers in the list shape when all is set', async () => {
    const addresses = [v4('93.184.216.34'), v6('2606:4700::1')];
    const { resolve } = fakeResolve(addresses);
    const result = await run(guardedLookup(false, resolve), { all: true });
    expect(result.err).toBeNull();
    expect(result.address).toEqual(addresses);
  });

  it.each([
    [[v4('169.254.169.254')], 'resolved to a link-local address'],
    [[v4('93.184.216.34'), v4('169.254.169.254')], 'resolved to a link-local address'],
    [[v4('93.184.216.34'), v6('fd00:ec2::254')], 'resolved to a cloud metadata address'],
    [[v4('10.0.0.5')], 'resolved to a private address'],
    [[v6('2606:4700::1'), v6('::1')], 'resolved to a loopback address'],
  ])('blocks when any address is blocked: %j', async (addresses, reason) => {
    for (const all of [true, false]) {
      const result = await run(guardedLookup(false, fakeResolve(addresses).resolve), { all });
      expect(result.err).toBeInstanceOf(UpstreamBlockedError);
      expect(result.err?.message).toBe(reason);
      expect(isUpstreamBlocked(result.err)).toBe(true);
    }
  });

  it('allows private addresses with the opt-in, but never metadata', async () => {
    const privateOk = await run(guardedLookup(true, fakeResolve([v4('10.0.0.5')]).resolve), {});
    expect(privateOk).toEqual({ err: null, address: '10.0.0.5', family: 4 });

    const mixed = [v4('10.0.0.5'), v4('169.254.169.254')];
    const metadata = await run(guardedLookup(true, fakeResolve(mixed).resolve), {});
    expect(isUpstreamBlocked(metadata.err)).toBe(true);
  });

  it('passes resolver errors through unchanged', async () => {
    const failure: NodeJS.ErrnoException = new Error('getaddrinfo ENOTFOUND');
    failure.code = 'ENOTFOUND';
    const result = await run(guardedLookup(false, fakeResolve([], failure).resolve), {});
    expect(result.err).toBe(failure);
    expect(isUpstreamBlocked(result.err)).toBe(false);
  });

  it('treats an empty answer as not found', async () => {
    const result = await run(guardedLookup(false, fakeResolve([]).resolve), {});
    expect(result.err?.code).toBe('ENOTFOUND');
  });
});

describe('createUpstreamAgent', () => {
  it('picks the agent class from the upstream protocol, with keep-alive and the guard', () => {
    const https = createUpstreamAgent(new URL('https://api.example.com'), false);
    const http = createUpstreamAgent(new URL('http://api.example.com'), false);
    expect(https).toBeInstanceOf(HttpsAgent);
    expect(http).toBeInstanceOf(HttpAgent);
    expect(http).not.toBeInstanceOf(HttpsAgent);
    const options = (http as HttpAgent & { options: { keepAlive?: boolean; lookup?: unknown } })
      .options;
    expect(options.keepAlive).toBe(true);
    expect(typeof options.lookup).toBe('function');
    https.destroy();
    http.destroy();
  });
});

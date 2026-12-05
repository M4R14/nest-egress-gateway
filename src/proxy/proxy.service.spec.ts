import type { ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';
import type { AuditRecord, AuditService } from '../audit/audit.service';
import type { CallerAuthService } from '../auth/caller-auth.service';
import type { KeyService } from '../keys/key.service';
import type { AccessDecision } from '../policy/access-policy.service';
import type { RateLimitDecision, RateLimitService } from '../rate-limit/rate-limit.service';
import { DEFAULT_CIRCUIT_BREAKER, type ProviderConfig } from '../registry/provider-config';
import type { RegistryService } from '../registry/registry.service';
import type { ShutdownService } from '../shutdown/shutdown.service';
import type { ForwardResult, UpstreamService } from '../upstream/upstream.service';
import { type ProxyRequest, ProxyService } from './proxy.service';

const provider: ProviderConfig = {
  name: 'sms',
  upstream: new URL('https://api.sms.example.com'),
  auth: { type: 'header', name: 'x-api-key', prefix: '', key: { env: 'SMS_KEY' } },
  timeoutMs: 30_000,
  allowedCallers: new Set(['billing']),
  allowedPaths: ['/**'],
  allowPrivateNetwork: false,
  circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER },
};

interface Sent {
  status: number;
  headers: Record<string, unknown>;
  body: { error: { code: string; message: string } };
}

/** Mocks for every collaborator, plus a shared call log to assert the order. */
function setup(
  overrides: {
    caller?: { name: string } | undefined;
    provider?: ProviderConfig | undefined;
    limit?: RateLimitDecision;
    decision?: AccessDecision;
    key?: () => Promise<string>;
    forward?: ForwardResult;
    refusing?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const record: AuditRecord = {
    requestId: 'req-1',
    caller: null,
    provider: null,
    egressError: null,
  };
  const has = (k: keyof typeof overrides) => k in overrides;

  const audit = {
    start: jest.fn(() => {
      calls.push('audit.start');
      return record;
    }),
  };
  const auth = {
    authenticate: jest.fn(() => {
      calls.push('auth');
      return has('caller') ? overrides.caller : { name: 'billing' };
    }),
  };
  const rateLimit = {
    consume: jest.fn(() => {
      calls.push('rateLimit');
      return Promise.resolve<RateLimitDecision>(overrides.limit ?? { ok: true });
    }),
  };
  const registry = {
    findProvider: jest.fn(() => {
      calls.push('registry');
      return has('provider') ? overrides.provider : provider;
    }),
  };
  const policy = {
    check: jest.fn((): AccessDecision => {
      calls.push('policy');
      return overrides.decision ?? { ok: true };
    }),
  };
  const keys = {
    getKey: jest.fn(() => {
      calls.push('key');
      return (overrides.key ?? (() => Promise.resolve('sms-secret')))();
    }),
  };
  const upstream = {
    forward: jest.fn(() => {
      calls.push('forward');
      return Promise.resolve<ForwardResult>(overrides.forward ?? 'forwarded');
    }),
  };

  const shutdown = {
    refusing: overrides.refusing ?? false,
    track: jest.fn(),
  };

  const service = new ProxyService(
    audit as unknown as AuditService,
    auth as unknown as CallerAuthService,
    rateLimit as unknown as RateLimitService,
    registry as unknown as RegistryService,
    policy,
    keys as unknown as KeyService,
    upstream as unknown as UpstreamService,
    shutdown as unknown as ShutdownService,
  );

  const sent: Sent[] = [];
  const res = {
    headersSent: false,
    writeHead(status: number, headers: Record<string, unknown>) {
      sent.push({ status, headers, body: undefined as never });
    },
    end(body: string) {
      sent[sent.length - 1].body = JSON.parse(body) as Sent['body'];
    },
  } as unknown as ServerResponse;

  const run = (url = '/sms/v1/messages?x=1') => {
    const req = { url, originalUrl: url, headers: {}, method: 'GET' } as unknown as ProxyRequest;
    return { req, done: service.handle(req, res) };
  };
  return {
    run,
    calls,
    sent,
    record,
    mocks: { audit, auth, rateLimit, registry, policy, keys, upstream, shutdown },
  };
}

describe('ProxyService pipeline', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  it('runs every step in order and forwards the rewritten request', async () => {
    const t = setup();
    const { req, done } = t.run();
    await done;

    expect(t.calls).toEqual([
      'audit.start',
      'auth',
      'rateLimit',
      'registry',
      'policy',
      'key',
      'forward',
    ]);
    expect(t.sent).toHaveLength(0);
    // Counted as in flight from the start, so shutdown waits for it.
    expect(t.mocks.shutdown.track).toHaveBeenCalledTimes(1);
    expect(t.record).toMatchObject({ caller: 'billing', provider: 'sms', egressError: null });
    expect(t.mocks.registry.findProvider).toHaveBeenCalledWith('sms');
    expect(t.mocks.policy.check).toHaveBeenCalledWith(
      { name: 'billing' },
      provider,
      '/v1/messages',
      'GET',
    );
    // The provider prefix is cut and the query kept.
    expect(req.url).toBe('/v1/messages?x=1');
    expect(t.mocks.upstream.forward).toHaveBeenCalledWith(
      req,
      expect.anything(),
      expect.objectContaining({ provider, key: 'sms-secret', requestId: 'req-1' }),
    );
  });

  it('refuses with 503 shutting_down before authentication while shutting down', async () => {
    const t = setup({ refusing: true });
    await t.run().done;

    // Nothing else runs, and the refused request is not counted as in flight.
    expect(t.calls).toEqual(['audit.start']);
    expect(t.mocks.shutdown.track).not.toHaveBeenCalled();
    expect(t.sent[0].status).toBe(503);
    expect(t.sent[0].headers).toMatchObject({
      connection: 'close',
      'x-egress-error': 'shutting_down',
    });
    expect(t.sent[0].body.error.code).toBe('shutting_down');
    expect(t.record).toMatchObject({ caller: null, provider: null, egressError: 'shutting_down' });
  });

  it('stops at authentication: 401 with www-authenticate, no registry lookup', async () => {
    const t = setup({ caller: undefined });
    await t.run().done;

    expect(t.calls).toEqual(['audit.start', 'auth']);
    expect(t.sent[0].status).toBe(401);
    expect(t.sent[0].headers).toMatchObject({
      'www-authenticate': 'Bearer',
      'x-egress-error': 'unauthenticated',
    });
    expect(t.record).toMatchObject({ caller: null, egressError: 'unauthenticated' });
  });

  it('answers 429 with retry-after after authentication and before any path check', async () => {
    const t = setup({ limit: { ok: false, retryAfterSeconds: 7 } });
    await t.run('/sms/../admin').done;

    expect(t.calls).toEqual(['audit.start', 'auth', 'rateLimit']);
    expect(t.mocks.rateLimit.consume).toHaveBeenCalledWith({ name: 'billing' });
    expect(t.sent[0].status).toBe(429);
    expect(t.sent[0].headers).toMatchObject({
      'retry-after': '7',
      'x-egress-error': 'rate_limited',
    });
    expect(t.sent[0].body.error.code).toBe('rate_limited');
    expect(t.record).toMatchObject({
      caller: 'billing',
      provider: null,
      egressError: 'rate_limited',
    });
  });

  it('does not spend the rate limit on an unauthenticated request', async () => {
    const t = setup({ caller: undefined });
    await t.run().done;

    expect(t.mocks.rateLimit.consume).not.toHaveBeenCalled();
  });

  it('answers 400 for a dot segment before any provider lookup', async () => {
    const t = setup();
    await t.run('/sms/../admin').done;

    expect(t.calls).toEqual(['audit.start', 'auth', 'rateLimit']);
    expect(t.sent[0].status).toBe(400);
    expect(t.sent[0].body.error.code).toBe('invalid_path');
    expect(t.record.caller).toBe('billing');
  });

  it('answers 404 when the path names no provider', async () => {
    const t = setup();
    await t.run('/').done;

    expect(t.calls).toEqual(['audit.start', 'auth', 'rateLimit']);
    expect(t.sent[0].status).toBe(404);
    expect(t.sent[0].body.error).toEqual({
      code: 'unknown_provider',
      message: 'no provider in path',
    });
  });

  it('answers 404 for an unknown provider and stops before the policy', async () => {
    const t = setup({ provider: undefined });
    await t.run('/nope/x').done;

    expect(t.calls).toEqual(['audit.start', 'auth', 'rateLimit', 'registry']);
    expect(t.sent[0].status).toBe(404);
    expect(t.sent[0].body.error.message).toBe('unknown provider "nope"');
    expect(t.record.provider).toBeNull();
  });

  it.each([
    ['caller_not_allowed', 'caller "billing" may not use provider "sms"'],
    ['path_not_allowed', 'path not allowed for provider "sms"'],
    ['method_not_allowed', 'method not allowed for this path on provider "sms"'],
  ] as const)('answers 403 %s and stops before the key fetch', async (code, message) => {
    const t = setup({ decision: { ok: false, code, message } });
    await t.run().done;

    expect(t.calls).toEqual(['audit.start', 'auth', 'rateLimit', 'registry', 'policy']);
    expect(t.sent[0].status).toBe(403);
    expect(t.sent[0].body.error).toEqual({ code, message });
    expect(t.record).toMatchObject({ provider: 'sms', egressError: code });
    expect(t.mocks.keys.getKey).not.toHaveBeenCalled();
  });

  it('answers 503 key_unavailable and stops before forwarding, without the cause', async () => {
    const t = setup({ key: () => Promise.reject(new Error('env SMS_KEY is not set')) });
    await t.run().done;

    expect(t.calls).toEqual(['audit.start', 'auth', 'rateLimit', 'registry', 'policy', 'key']);
    expect(t.sent[0].status).toBe(503);
    expect(t.sent[0].body.error).toEqual({
      code: 'key_unavailable',
      message: 'key for provider "sms" unavailable',
    });
    expect(t.mocks.upstream.forward).not.toHaveBeenCalled();
  });

  it('answers 503 upstream_circuit_open when the breaker is open', async () => {
    const t = setup({ forward: 'circuit_open' });
    await t.run().done;

    expect(t.calls.at(-1)).toBe('forward');
    expect(t.sent[0].status).toBe(503);
    expect(t.sent[0].body.error).toEqual({
      code: 'upstream_circuit_open',
      message: 'provider "sms" is failing; try again later',
    });
    expect(t.record.egressError).toBe('upstream_circuit_open');
  });

  it('lets the upstream service report its errors through the fail callback', async () => {
    const t = setup();
    t.mocks.upstream.forward.mockImplementationOnce((...args: unknown[]) => {
      const request = args[2] as { fail(s: number, c: string, m: string): void };
      request.fail(504, 'upstream_timeout', 'provider "sms" timed out');
      return Promise.resolve<ForwardResult>('forwarded');
    });
    await t.run().done;

    expect(t.sent[0].status).toBe(504);
    expect(t.sent[0].headers['x-egress-error']).toBe('upstream_timeout');
    expect(t.record.egressError).toBe('upstream_timeout');
  });
});

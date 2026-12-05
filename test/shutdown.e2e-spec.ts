import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type BeforeApplicationShutdown,
  Injectable,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AuditEntry } from '../src/audit/audit-logger';
import type { ShutdownOptions } from '../src/shutdown/shutdown.options';
import { ShutdownService } from '../src/shutdown/shutdown.service';
import { UpstreamService } from '../src/upstream/upstream.service';
import {
  BILLING_TOKEN,
  CALLERS,
  captureAudit,
  createApp,
  type Mock,
  startMock,
  waitFor,
} from './support';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

describe('graceful shutdown (e2e)', () => {
  let mock: Mock;
  let app: NestExpressApplication | undefined;
  let audit: ReturnType<typeof captureAudit>;
  let port: number;

  const yaml = () => `${CALLERS}
providers:
  slow:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;

  /** A listening app on a free port, so close() really closes a server. */
  const start = async (shutdown: Partial<ShutdownOptions>, providers: object[] = []) => {
    audit = captureAudit();
    app = await createApp(yaml(), {
      env: { SMS_KEY: 'sms-secret' },
      auditLogger: audit.logger,
      shutdown,
      providers: providers as never,
    });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
    return app;
  };

  /** One connection per call, so a refused request cannot reuse a socket held by another. */
  const get = (path: string, token: string | null = BILLING_TOKEN) =>
    new Promise<Reply>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path,
          agent: false,
          headers: token ? { authorization: `Bearer ${token}` } : {},
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });

  const shutdownService = () => app!.get(ShutdownService);
  /** Starts close() and returns once the gateway is draining. */
  const beginClose = async () => {
    const closing = app!.close();
    await waitFor(() => (shutdownService().draining ? true : undefined));
    return closing;
  };
  const auditFor = (path: string) => audit.entries.find((e) => e.path === path) as AuditEntry;

  beforeAll(async () => {
    mock = await startMock();
  });
  beforeEach(() => {
    // waitFor() below looks for this test's own request, not an earlier one.
    mock.hits.length = 0;
  });
  beforeEach(() => {
    // waitFor() looks for this test's own request, not one from an earlier test.
    mock.hits.length = 0;
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  afterAll(async () => {
    await mock.close();
  });

  it('lets a slow in-flight request finish with the full body, then closes', async () => {
    await start({ graceMs: 5000 });
    const slow = get('/slow/slow?ms=600');
    await waitFor(() => mock.hits.find((h) => h === '/slow?ms=600'));

    const started = Date.now();
    const closing = beginClose();
    const reply = await slow;
    await closing;

    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ waited: 600 });
    // close() waited for the request instead of cutting it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(auditFor('/slow/slow')).toMatchObject({
      caller: 'billing',
      provider: 'slow',
      status: 200,
      egressError: null,
      aborted: false,
    });
  });

  it('answers /healthz with 503 draining and refuses new requests with 503 shutting_down', async () => {
    await start({ graceMs: 5000 });
    expect((await get('/healthz', null)).status).toBe(200);
    const slow = get('/slow/slow?ms=600');
    await waitFor(() => mock.hits.find((h) => h === '/slow?ms=600'));
    const closing = beginClose();

    const health = await get('/healthz', null);
    expect(health.status).toBe(503);
    expect(JSON.parse(health.body)).toEqual({ status: 'draining' });

    const refused = await get('/slow/fresh');
    expect(refused.status).toBe(503);
    expect(refused.headers['x-egress-error']).toBe('shutting_down');
    expect(refused.headers.connection).toBe('close');
    expect(refused.headers['x-request-id']).toBeDefined();
    const body = JSON.parse(refused.body) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('shutting_down');
    // Not forwarded, and nothing secret in the message.
    expect(mock.hits).not.toContain('/fresh');
    expect(refused.body).not.toContain(BILLING_TOKEN);
    expect(refused.body).not.toContain('sms-secret');
    // Refused before authentication, so even a request without a token gets the same answer.
    expect((await get('/slow/fresh', null)).headers['x-egress-error']).toBe('shutting_down');

    expect((await slow).status).toBe(200);
    await closing;

    const refusedLine = await waitFor(() =>
      audit.entries.find((e) => e.path === '/slow/fresh' && e.caller === null),
    );
    expect(refusedLine).toMatchObject({
      caller: null,
      provider: null,
      status: 503,
      egressError: 'shutting_down',
      aborted: false,
    });
    expect(audit.entries.filter((e) => e.egressError === 'shutting_down')).toHaveLength(2);
  });

  it('keeps serving during the delay while /healthz already says draining', async () => {
    await start({ delayMs: 400, graceMs: 5000 });
    const slow = get('/slow/slow?ms=900');
    await waitFor(() => mock.hits.find((h) => h === '/slow?ms=900'));
    const started = Date.now();
    const closing = beginClose();

    expect((await get('/healthz', null)).status).toBe(503);
    // Still served: the load balancer has not had time to react yet.
    const served = await get('/slow/during-delay');
    expect(served.status).toBe(200);
    expect(served.headers['x-egress-error']).toBeUndefined();

    // After the delay the gateway refuses, while the slow request is still running.
    await waitFor(() => (shutdownService().refusing ? true : undefined));
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect((await get('/slow/after-delay')).headers['x-egress-error']).toBe('shutting_down');

    expect((await slow).status).toBe(200);
    await closing;
    expect(auditFor('/slow/during-delay')).toMatchObject({ status: 200, aborted: false });
  });

  it('cuts a request that outlasts the grace period, and close() takes about that long', async () => {
    await start({ graceMs: 200 });
    const slow = get('/slow/slow?ms=1000');
    // Not a gateway answer: the connection is cut, so the client sees an error.
    const outcome = slow.then(
      (reply) => ({ reply }),
      (error: NodeJS.ErrnoException) => ({ error }),
    );
    await waitFor(() => mock.hits.find((h) => h === '/slow?ms=1000'));

    const started = Date.now();
    await app!.close();
    const took = Date.now() - started;

    expect(took).toBeGreaterThanOrEqual(190);
    expect(took).toBeLessThan(1500);
    const result = await outcome;
    expect('error' in result).toBe(true);
    // It never got an answer, so the line has no status and is marked aborted.
    const line = await waitFor(() => audit.entries.find((e) => e.path === '/slow/slow'));
    expect(line).toMatchObject({
      caller: 'billing',
      provider: 'slow',
      status: null,
      egressError: null,
      aborted: true,
    });
    expect(line.durationMs).toBeGreaterThanOrEqual(190);
  });

  it('closes at once when nothing is in flight', async () => {
    await start({ delayMs: 0, graceMs: 5000 });
    await get('/slow/quick');
    const started = Date.now();
    await app!.close();
    expect(Date.now() - started).toBeLessThan(500);
  });

  describe('hook order', () => {
    const events: string[] = [];

    @Injectable()
    class Probe implements OnModuleDestroy, BeforeApplicationShutdown, OnApplicationShutdown {
      onModuleDestroy() {
        events.push(`probe.onModuleDestroy (in flight: ${shutdownInFlight()})`);
      }
      beforeApplicationShutdown() {
        events.push(`probe.beforeApplicationShutdown (in flight: ${shutdownInFlight()})`);
      }
      onApplicationShutdown() {
        events.push('probe.onApplicationShutdown');
      }
    }
    let shutdownInFlight = () => -1;

    it('waits for requests before it destroys agents: onModuleDestroy, beforeApplicationShutdown, server close, onApplicationShutdown', async () => {
      events.length = 0;
      await start({ graceMs: 5000 }, [Probe]);
      const shutdown = shutdownService();
      shutdownInFlight = () => shutdown.inFlight;

      // Record the real hooks of the real services, without replacing them.
      const drain = shutdown.onModuleDestroy.bind(shutdown);
      jest.spyOn(shutdown, 'onModuleDestroy').mockImplementation(async () => {
        events.push('shutdown.onModuleDestroy started');
        await drain();
        events.push(`shutdown.onModuleDestroy done (in flight: ${shutdown.inFlight})`);
      });
      const upstream = app!.get(UpstreamService);
      const teardown = upstream.onApplicationShutdown.bind(upstream);
      jest.spyOn(upstream, 'onApplicationShutdown').mockImplementation(() => {
        events.push('upstream.onApplicationShutdown (agents and breakers destroyed)');
        teardown();
      });
      // The HTTP server is closed between beforeApplicationShutdown and onApplicationShutdown.
      app!.getHttpServer().once('close', () => events.push('http server closed'));

      const slow = get('/slow/slow?ms=500');
      await waitFor(() => mock.hits.find((h) => h === '/slow?ms=500'));
      const closing = app!.close();
      const reply = await slow;
      await closing;

      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body)).toEqual({ waited: 500 });
      // Nest runs onModuleDestroy module by module, so the order of these two is not
      // fixed. Either way, the request is still running when they start.
      expect(events.slice(0, 2)).toEqual(
        expect.arrayContaining([
          'probe.onModuleDestroy (in flight: 1)',
          'shutdown.onModuleDestroy started',
        ]),
      );
      // The wait ends only when the request has finished; then the rest follows in Nest's order.
      expect(events.slice(2, 5)).toEqual([
        'shutdown.onModuleDestroy done (in flight: 0)',
        'probe.beforeApplicationShutdown (in flight: 0)',
        'http server closed',
      ]);
      // Agents and breakers go only in onApplicationShutdown, after the server is closed.
      expect(events.slice(5).sort()).toEqual([
        'probe.onApplicationShutdown',
        'upstream.onApplicationShutdown (agents and breakers destroyed)',
      ]);
    });
  });
});

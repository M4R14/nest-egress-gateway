import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type { AuditEntry } from '../src/audit/audit-logger';
import {
  BILLING_TOKEN,
  CALLERS,
  CapturingLogger,
  captureAudit,
  createApp,
  type Echo,
  type Mock,
  REPORTS_TOKEN,
  startMock,
  waitFor,
} from './support';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('hardening (e2e)', () => {
  let mock: Mock;
  let app: NestExpressApplication;
  let audit: ReturnType<typeof captureAudit>;
  const logs = new CapturingLogger();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeAll(async () => {
    process.on('unhandledRejection', onUnhandled);
    mock = await startMock();
    audit = captureAudit();
    app = await createApp(
      `${CALLERS}
providers:
  sms:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  # "localhost" is a hostname, so only the connect-time lookup can catch it.
  local-blocked:
    upstream: http://localhost:${mock.port}
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  local-allowed:
    upstream: http://localhost:${mock.port}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  flaky:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
    circuitBreaker: { volumeThreshold: 3, resetTimeoutMs: 60000 }
  picky:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
    circuitBreaker: { volumeThreshold: 3, resetTimeoutMs: 60000 }
  recovering:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
    circuitBreaker: { volumeThreshold: 2, resetTimeoutMs: 1000 }
  down:
    upstream: http://127.0.0.1:1
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
    circuitBreaker: { volumeThreshold: 2, resetTimeoutMs: 60000 }
`,
      { env: { SMS_KEY: 'sms-secret' }, auditLogger: audit.logger, logger: logs },
    );
  });

  afterAll(async () => {
    await app?.close();
    await mock?.close();
    process.off('unhandledRejection', onUnhandled);
  });

  const http = () =>
    request.agent(app.getHttpServer()).set('authorization', `Bearer ${BILLING_TOKEN}`);
  const hitsFor = (prefix: string) => mock.hits.filter((url) => url.startsWith(prefix)).length;
  const auditFor = (requestId: string) =>
    waitFor(() => audit.entries.find((entry) => entry.requestId === requestId));

  describe('SSRF guard', () => {
    it('returns 502 upstream_blocked when a hostname resolves to loopback without the opt-in', async () => {
      const before = mock.hits.length;
      const res = await http().get('/local-blocked/v1/blocked-path').expect(502);
      expect(res.headers['x-egress-error']).toBe('upstream_blocked');
      expect(res.body).toEqual({
        error: {
          code: 'upstream_blocked',
          message: 'provider "local-blocked" upstream address is not allowed',
        },
      });
      expect(mock.hits.length).toBe(before);
    });

    it('logs the provider and the reason, never the URL', () => {
      const line = logs.lines.find((l) => l.includes('provider "local-blocked" blocked'));
      expect(line).toContain('resolved to a loopback address');
      expect(line).not.toContain('localhost');
      expect(line).not.toContain(String(mock.port));
      expect(line).not.toContain('blocked-path');
    });

    it('lets the same hostname through with allowPrivateNetwork', async () => {
      const res = await http().get('/local-allowed/v1/x').expect(200);
      expect((res.body as Echo).url).toBe('/v1/x');
    });

    // Nest's logger is global, so these pass the shared one to keep it in place.
    it('refuses to start with a loopback IP literal without the opt-in', async () => {
      const yaml = `${CALLERS}
providers:
  sms:
    upstream: ${mock.base}
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;
      await expect(createApp(yaml, { env: { SMS_KEY: 'k' }, logger: logs })).rejects.toThrow(
        /providers\.sms\.upstream: 127\.0\.0\.1 is a loopback address; set allowPrivateNetwork: true/,
      );
    });

    it('refuses to start with the metadata IP literal, even with the opt-in', async () => {
      const yaml = `${CALLERS}
providers:
  meta:
    upstream: http://169.254.169.254/latest
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;
      await expect(createApp(yaml, { env: { SMS_KEY: 'k' }, logger: logs })).rejects.toThrow(
        /providers\.meta\.upstream: 169\.254\.169\.254 is a link-local address; which is always blocked/,
      );
    });
  });

  describe('circuit breaker', () => {
    it('passes 5xx through, then opens and answers 503 without calling the provider', async () => {
      for (let i = 0; i < 3; i++) {
        const res = await http().get('/flaky/status/500').expect(500);
        expect(res.headers['x-from']).toBe('mock');
        expect(res.headers['x-egress-error']).toBeUndefined();
      }
      expect(hitsFor('/status/500')).toBeGreaterThanOrEqual(3);
      const before = mock.hits.length;

      const res = await http().get('/flaky/v1/anything').expect(503);
      expect(res.headers['x-egress-error']).toBe('upstream_circuit_open');
      expect(res.body).toEqual({
        error: {
          code: 'upstream_circuit_open',
          message: 'provider "flaky" is failing; try again later',
        },
      });
      await http().get('/flaky/status/200').expect(503);
      expect(mock.hits.length).toBe(before);
      expect(logs.lines.some((l) => l.includes('provider "flaky" circuit opened'))).toBe(true);
    });

    it('keeps other providers working while one is open', async () => {
      await http().get('/sms/v1/x').expect(200);
    });

    it('does not count 4xx', async () => {
      for (let i = 0; i < 10; i++) await http().get('/picky/status/404').expect(404);
      await http().get('/picky/status/429').expect(429);
      const res = await http().get('/picky/v1/x').expect(200);
      expect(res.headers['x-from']).toBe('mock');
    });

    it('counts network errors', async () => {
      await http().get('/down/v1').expect(502);
      await http().get('/down/v1').expect(502);
      const res = await http().get('/down/v1').expect(503);
      expect(res.headers['x-egress-error']).toBe('upstream_circuit_open');
    });

    it('lets one trial call through after resetTimeoutMs and closes on success', async () => {
      await http().get('/recovering/status/503').expect(503);
      await http().get('/recovering/status/503').expect(503);
      const open = await http().get('/recovering/v1').expect(503);
      expect(open.headers['x-egress-error']).toBe('upstream_circuit_open');

      await new Promise((resolve) => setTimeout(resolve, 1100));
      const trial = await http().get('/recovering/v1').expect(200);
      expect(trial.headers['x-egress-error']).toBeUndefined();
      await http().get('/recovering/v1').expect(200);
    });
  });

  describe('request id', () => {
    it('forwards a valid x-request-id and echoes it', async () => {
      const res = await http().get('/sms/v1/x').set('x-request-id', 'req-abc.123_X').expect(200);
      expect(res.headers['x-request-id']).toBe('req-abc.123_X');
      expect((res.body as Echo).headers['x-request-id']).toBe('req-abc.123_X');
    });

    it.each(['bad id', 'a'.repeat(129), 'x"y', 'a/b'])('replaces the invalid id %p', async (id) => {
      const res = await http().get('/sms/v1/x').set('x-request-id', id).expect(200);
      const sent = res.headers['x-request-id'];
      expect(sent).toMatch(UUID);
      expect((res.body as Echo).headers['x-request-id']).toBe(sent);
    });

    it('generates one when none is sent', async () => {
      const res = await http().get('/sms/v1/x').expect(200);
      expect(res.headers['x-request-id']).toMatch(UUID);
      expect((res.body as Echo).headers['x-request-id']).toBe(res.headers['x-request-id']);
    });

    it('is on gateway error responses too', async () => {
      const anon = await request(app.getHttpServer())
        .get('/sms/v1/x')
        .set('x-request-id', 'req-401')
        .expect(401);
      expect(anon.headers['x-request-id']).toBe('req-401');
      const blocked = await http().get('/local-blocked/v1').set('x-request-id', 'req-502');
      expect(blocked.headers['x-request-id']).toBe('req-502');
      const generated = await http().get('/nope/v1').expect(404);
      expect(generated.headers['x-request-id']).toMatch(UUID);
    });
  });

  describe('audit log', () => {
    it('writes one line for a proxied request, without the query', async () => {
      const res = await http()
        .post('/sms/v1/messages?to=66812345678&api_key=query-secret')
        .set('x-request-id', 'audit-ok')
        .send('{"text":"body-secret"}')
        .expect(200);
      expect(res.headers['x-request-id']).toBe('audit-ok');

      const entry = await auditFor('audit-ok');
      expect(entry).toEqual<AuditEntry>({
        ts: expect.any(String) as string,
        requestId: 'audit-ok',
        caller: 'billing',
        provider: 'sms',
        method: 'POST',
        path: '/sms/v1/messages',
        status: 200,
        durationMs: expect.any(Number) as number,
        egressError: null,
        aborted: false,
      });
      expect(new Date(entry.ts).toISOString()).toBe(entry.ts);
      expect(entry.durationMs).toBeGreaterThanOrEqual(0);
      const line = JSON.stringify(entry);
      for (const secret of ['query-secret', '66812345678', 'body-secret', 'sms-secret']) {
        expect(line).not.toContain(secret);
      }
      expect(audit.entries.filter((e) => e.requestId === 'audit-ok')).toHaveLength(1);
    });

    it('records gateway errors with their code', async () => {
      await request(app.getHttpServer())
        .get('/sms/v1/x')
        .set('x-egress-token', REPORTS_TOKEN)
        .set('x-request-id', 'audit-403')
        .expect(403);
      expect(await auditFor('audit-403')).toMatchObject({
        caller: 'reports',
        provider: 'sms',
        method: 'GET',
        path: '/sms/v1/x',
        status: 403,
        egressError: 'caller_not_allowed',
        aborted: false,
      });
    });

    it('records unauthenticated requests with no caller or provider', async () => {
      await request(app.getHttpServer())
        .get('/sms/v1/x')
        .set('authorization', 'Bearer egt_wrong')
        .set('x-request-id', 'audit-401')
        .expect(401);
      const entry = await auditFor('audit-401');
      expect(entry).toMatchObject({
        caller: null,
        provider: null,
        status: 401,
        egressError: 'unauthenticated',
      });
      expect(JSON.stringify(entry)).not.toContain('egt_wrong');
    });

    it('records an unknown provider as null, not as the caller input', async () => {
      await http().get('/nope/v1').set('x-request-id', 'audit-404').expect(404);
      expect(await auditFor('audit-404')).toMatchObject({
        caller: 'billing',
        provider: null,
        path: '/nope/v1',
        egressError: 'unknown_provider',
      });
    });

    it('records provider 5xx as passed through, and the open breaker as a gateway error', async () => {
      await http().get('/sms/status/502').set('x-request-id', 'audit-5xx').expect(502);
      expect(await auditFor('audit-5xx')).toMatchObject({ status: 502, egressError: null });
      await http().get('/flaky/v1').set('x-request-id', 'audit-open').expect(503);
      expect(await auditFor('audit-open')).toMatchObject({
        provider: 'flaky',
        status: 503,
        egressError: 'upstream_circuit_open',
      });
    });

    it('caps the path at 512 chars', async () => {
      await http()
        .get(`/sms/${'a'.repeat(2000)}`)
        .set('x-request-id', 'audit-long')
        .expect(200);
      expect((await auditFor('audit-long')).path).toHaveLength(512);
    });

    it('records a client that went away before the answer', async () => {
      // supertest listens per request; a raw client needs a real port.
      const server = app.getHttpServer();
      if (!server.listening) await new Promise<void>((resolve) => server.listen(0, resolve));
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolve) => {
        const req = httpRequest({
          port,
          path: '/sms/slow?ms=400',
          headers: { authorization: `Bearer ${BILLING_TOKEN}`, 'x-request-id': 'audit-abort' },
        });
        req.on('error', () => resolve());
        req.end();
        setTimeout(() => req.destroy(), 100);
      });
      const entry = await auditFor('audit-abort');
      expect(entry).toMatchObject({
        caller: 'billing',
        provider: 'sms',
        status: null,
        aborted: true,
        egressError: null,
      });
      // The abort must not count as a provider failure or leave a rejection behind.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await http().get('/sms/v1/x').expect(200);
    });

    it('writes nothing for GET /healthz', async () => {
      const before = audit.entries.length;
      await request(app.getHttpServer())
        .get('/healthz')
        .set('x-request-id', 'audit-health')
        .expect(200);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(audit.entries.length).toBe(before);
    });

    it('left no unhandled promise rejections', () => {
      expect(unhandled).toEqual([]);
    });
  });
});

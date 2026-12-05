import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  BILLING_TOKEN,
  captureAudit,
  createApp,
  type Mock,
  REPORTS_TOKEN,
  sha256,
  startMock,
  waitFor,
} from './support';

describe('rate limit (e2e)', () => {
  let mock: Mock;
  let app: NestExpressApplication;
  let audit: ReturnType<typeof captureAudit>;

  beforeAll(async () => {
    mock = await startMock();
    audit = captureAudit();
    // billing has a tiny budget; reports uses defaults.rateLimit.
    app = await createApp(
      `
defaults:
  rateLimit: { points: 50, durationSeconds: 60 }
callers:
  billing:
    tokenSha256: "${sha256(BILLING_TOKEN)}"
    rateLimit: { points: 3, durationSeconds: 60 }
  reports:
    tokenSha256: "${sha256(REPORTS_TOKEN)}"
providers:
  sms:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing, reports]
    allowedPaths: ["/v1/**"]
`,
      { env: { SMS_KEY: 'sms-secret' }, auditLogger: audit.logger },
    );
  });

  afterAll(async () => {
    await app?.close();
    await mock?.close();
  });

  const as = (token: string) =>
    request.agent(app.getHttpServer()).set('authorization', `Bearer ${token}`);

  it('answers 429 with retry-after after N requests, while another caller still passes', async () => {
    const billing = as(BILLING_TOKEN);
    for (let i = 0; i < 3; i++) {
      await billing.get('/sms/v1/ok').expect(200);
    }
    const hitsBefore = mock.hits.length;

    const limited = await billing.get('/sms/v1/ok').expect(429);
    expect(limited.headers['x-egress-error']).toBe('rate_limited');
    expect(limited.headers['x-request-id']).toBeDefined();
    const retryAfter = limited.headers['retry-after'];
    expect(retryAfter).toMatch(/^[1-9][0-9]*$/);
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);
    expect((limited.body as { error: { code: string } }).error.code).toBe('rate_limited');
    // No key, token or caller secret in the message.
    expect(JSON.stringify(limited.body)).not.toMatch(/sms-secret|egt_|Bearer/);

    // The provider never saw the refused request.
    expect(mock.hits.length).toBe(hitsBefore);

    // Another caller has its own budget (here, the defaults).
    await as(REPORTS_TOKEN).get('/sms/v1/ok').expect(200);
    expect(mock.hits.length).toBe(hitsBefore + 1);
  });

  it('records rate_limited in the audit line with the caller name', async () => {
    // The line is written when the response finishes, just after the client has it.
    const line = await waitFor(() => audit.entries.find((e) => e.egressError === 'rate_limited'));
    expect(line).toMatchObject({
      caller: 'billing',
      provider: null,
      status: 429,
      egressError: 'rate_limited',
    });
  });

  it('refuses before path and provider checks, so a bad path cannot dodge the limit', async () => {
    const res = await as(BILLING_TOKEN).get('/nope/../x').expect(429);
    expect(res.headers['x-egress-error']).toBe('rate_limited');
  });

  it('does not count requests without a valid token against any caller', async () => {
    await request(app.getHttpServer()).get('/sms/v1/ok').expect(401);
    await request(app.getHttpServer())
      .get('/sms/v1/ok')
      .set('authorization', 'Bearer egt_wrong')
      .expect(401);
    // reports still has most of its budget, so the 401s did not drain it.
    await as(REPORTS_TOKEN).get('/sms/v1/ok').expect(200);
  });

  it('never rate limits /healthz', async () => {
    for (let i = 0; i < 60; i++) {
      await request(app.getHttpServer()).get('/healthz').expect(200);
    }
  });
});

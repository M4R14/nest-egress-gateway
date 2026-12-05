import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { captureAudit, createApp, type Mock, sha256, startMock } from './support';

const OLD_TOKEN = 'egt_billing_old_token';
const NEW_TOKEN = 'egt_billing_new_token';
const OTHER_TOKEN = 'egt_reports_token';

describe('caller token rotation (e2e)', () => {
  let mock: Mock;
  const apps: NestExpressApplication[] = [];

  const start = async (billingHashes: string, auditLogger = captureAudit().logger) => {
    const app = await createApp(
      `
callers:
  billing:
    tokenSha256: ${billingHashes}
  reports:
    tokenSha256: "${sha256(OTHER_TOKEN)}"
providers:
  sms:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`,
      { env: { SMS_KEY: 'sms-secret' }, auditLogger },
    );
    apps.push(app);
    return app;
  };
  const call = (app: NestExpressApplication, token: string) =>
    request(app.getHttpServer()).get('/sms/x').set('authorization', `Bearer ${token}`);

  beforeAll(async () => {
    mock = await startMock();
  });
  afterAll(async () => {
    await Promise.all(apps.map((app) => app.close()));
    await mock.close();
  });

  it('accepts both the old and the new token of one caller while both hashes are listed', async () => {
    const audit = captureAudit();
    const app = await start(`["${sha256(OLD_TOKEN)}", "${sha256(NEW_TOKEN)}"]`, audit.logger);

    await call(app, OLD_TOKEN).expect(200);
    await call(app, NEW_TOKEN).expect(200);
    await call(app, 'egt_neither').expect(401);
    // Both tokens are the same caller as far as the audit log is concerned.
    expect(audit.entries.map((e) => e.caller)).toEqual(['billing', 'billing', null]);
  });

  it('refuses the old token once its hash is removed', async () => {
    const app = await start(`"${sha256(NEW_TOKEN)}"`);

    await call(app, NEW_TOKEN).expect(200);
    const res = await call(app, OLD_TOKEN).expect(401);
    expect(res.headers['x-egress-error']).toBe('unauthenticated');
  });

  it('still accepts a caller written with the single-string form', async () => {
    const app = await start(`"${sha256(OLD_TOKEN)}"`);
    await call(app, OLD_TOKEN).expect(200);
    await call(app, NEW_TOKEN).expect(401);
  });

  it('keeps callers apart: another caller token is not accepted for billing paths', async () => {
    const app = await start(`["${sha256(OLD_TOKEN)}", "${sha256(NEW_TOKEN)}"]`);
    // "reports" is not in sms.allowedCallers, so its token is valid but forbidden.
    const res = await call(app, OTHER_TOKEN).expect(403);
    expect(res.headers['x-egress-error']).toBe('caller_not_allowed');
  });

  it('refuses to start when a hash of one caller is also listed for another', async () => {
    await expect(start(`["${sha256(OLD_TOKEN)}", "${sha256(OTHER_TOKEN)}"]`)).rejects.toThrow(
      /callers\.reports\.tokenSha256: same token hash as caller "billing"/,
    );
  });
});

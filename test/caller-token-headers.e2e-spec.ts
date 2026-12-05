import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  BILLING_TOKEN,
  CALLERS,
  createApp,
  type Echo,
  type Mock,
  REPORTS_TOKEN,
  startMock,
} from './support';

/** Providers shaped like the ones in docs/examples/local-agents.md. */
const providers = (base: string) => `
providers:
  anthropic:
    upstream: ${base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: ANTHROPIC_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  openai:
    upstream: ${base}
    allowPrivateNetwork: true
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: OPENAI_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;
const env = { ANTHROPIC_KEY: 'anthropic-secret', OPENAI_KEY: 'openai-secret' };

/** Every header value the provider saw, as one string, so no header can hide a token. */
const allValues = (echo: Echo) => Object.values(echo.headers).join('\n');

describe('configurable caller token headers (e2e)', () => {
  let mock: Mock;
  let custom: NestExpressApplication;
  let standard: NestExpressApplication;

  beforeAll(async () => {
    mock = await startMock();
    custom = await createApp(
      `gateway:
  callerTokenHeaders: [authorization, x-egress-token, x-api-key, x-team-token]
${CALLERS}${providers(mock.base)}`,
      { env },
    );
    standard = await createApp(`${CALLERS}${providers(mock.base)}`, { env });
  });

  afterAll(async () => {
    await custom?.close();
    await standard?.close();
    await mock?.close();
  });

  const onCustom = () => request(custom.getHttpServer());
  const onStandard = () => request(standard.getHttpServer());

  describe('with x-api-key configured', () => {
    it('accepts the token in x-api-key', async () => {
      await onCustom().get('/openai/v1/models').set('x-api-key', BILLING_TOKEN).expect(200);
    });

    it('does not pass the token to the provider, in any header', async () => {
      const res = await onCustom()
        .get('/openai/v1/models')
        .set('x-api-key', BILLING_TOKEN)
        .expect(200);
      const echo = res.body as Echo;
      expect(echo.headers['x-api-key']).toBeUndefined();
      expect(allValues(echo)).not.toContain(BILLING_TOKEN);
      expect(res.text).not.toContain(BILLING_TOKEN);
      expect(echo.headers.authorization).toBe('Bearer openai-secret');
    });

    it('sends the provider key, not the token, when the provider auth header is x-api-key', async () => {
      const res = await onCustom()
        .post('/anthropic/v1/messages')
        .set('x-api-key', BILLING_TOKEN)
        .send('{"model":"m"}')
        .expect(200);
      const echo = res.body as Echo;
      expect(echo.headers['x-api-key']).toBe('anthropic-secret');
      expect(allValues(echo)).not.toContain(BILLING_TOKEN);
    });

    it('strips every configured header, even when only some carry the token', async () => {
      const res = await onCustom()
        .get('/openai/v1/models')
        .set('authorization', `Bearer ${BILLING_TOKEN}`)
        .set('x-egress-token', BILLING_TOKEN)
        .set('x-api-key', BILLING_TOKEN)
        .set('x-team-token', BILLING_TOKEN)
        .set('x-keep-me', 'yes')
        .expect(200);
      const echo = res.body as Echo;
      for (const name of ['x-egress-token', 'x-api-key', 'x-team-token']) {
        expect(echo.headers[name]).toBeUndefined();
      }
      expect(allValues(echo)).not.toContain(BILLING_TOKEN);
      expect(echo.headers['x-keep-me']).toBe('yes');
    });

    it('strips a configured header that carries something other than the token', async () => {
      // A conflict is a 401 first, so use an empty value: absent for auth, still removed.
      const res = await onCustom()
        .get('/openai/v1/models')
        .set('authorization', `Bearer ${BILLING_TOKEN}`)
        .set('x-team-token', '')
        .expect(200);
      expect((res.body as Echo).headers['x-team-token']).toBeUndefined();
    });

    it('still accepts the built-in headers', async () => {
      await onCustom()
        .get('/openai/v1/models')
        .set('authorization', `Bearer ${BILLING_TOKEN}`)
        .expect(200);
      await onCustom().get('/openai/v1/models').set('x-egress-token', BILLING_TOKEN).expect(200);
    });

    it('accepts a custom header with a non-Bearer Authorization next to it', async () => {
      await onCustom()
        .get('/openai/v1/models')
        .set('authorization', 'Basic abc')
        .set('x-team-token', BILLING_TOKEN)
        .expect(200);
    });

    it('treats an empty value as absent', async () => {
      await onCustom()
        .get('/openai/v1/models')
        .set('x-api-key', '')
        .set('x-egress-token', BILLING_TOKEN)
        .expect(200);
      await onCustom().get('/openai/v1/models').set('x-api-key', '').expect(401);
    });

    it.each([
      [
        'x-api-key and Authorization',
        { 'x-api-key': REPORTS_TOKEN, authorization: `Bearer ${BILLING_TOKEN}` },
      ],
      [
        'x-api-key and x-egress-token',
        { 'x-api-key': BILLING_TOKEN, 'x-egress-token': REPORTS_TOKEN },
      ],
      ['x-team-token and x-api-key', { 'x-team-token': BILLING_TOKEN, 'x-api-key': 'egt_other' }],
    ])('returns 401 when %s hold different tokens', async (_label, headers) => {
      const res = await onCustom().get('/openai/v1/models').set(headers).expect(401);
      expect(res.headers['x-egress-error']).toBe('unauthenticated');
    });

    it('accepts the same token in several listed headers', async () => {
      await onCustom()
        .get('/openai/v1/models')
        .set('x-api-key', BILLING_TOKEN)
        .set('authorization', `Bearer ${BILLING_TOKEN}`)
        .expect(200);
    });

    it('returns 401 for an unknown token in x-api-key', async () => {
      await onCustom().get('/openai/v1/models').set('x-api-key', 'egt_nope').expect(401);
    });

    it('does not take a provider key sent in x-api-key as a token', async () => {
      await onCustom()
        .get('/anthropic/v1/messages')
        .set('x-api-key', 'anthropic-secret')
        .expect(401);
    });
  });

  describe('with the default config', () => {
    it('returns 401 for a token that is only in x-api-key', async () => {
      const res = await onStandard()
        .get('/openai/v1/models')
        .set('x-api-key', BILLING_TOKEN)
        .expect(401);
      expect(res.headers['x-egress-error']).toBe('unauthenticated');
      expect(res.text).not.toContain(BILLING_TOKEN);
    });

    it('still accepts Authorization and x-egress-token', async () => {
      await onStandard()
        .get('/openai/v1/models')
        .set('authorization', `Bearer ${BILLING_TOKEN}`)
        .expect(200);
      await onStandard().get('/openai/v1/models').set('x-egress-token', BILLING_TOKEN).expect(200);
    });

    it('does not forward a refused request to the provider', async () => {
      const before = mock.hits.length;
      await onStandard().get('/openai/v1/models').set('x-api-key', BILLING_TOKEN).expect(401);
      expect(mock.hits.length).toBe(before);
    });
  });
});

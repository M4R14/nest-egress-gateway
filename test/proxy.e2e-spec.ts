import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  BILLING_TOKEN,
  CALLERS,
  createApp,
  type Echo,
  type Mock,
  REPORTS_TOKEN,
  sha256,
  startMock,
} from './support';

describe('egress proxy (e2e)', () => {
  let mock: Mock;
  let app: NestExpressApplication;
  let mockBase: string;

  beforeAll(async () => {
    mock = await startMock();
    mockBase = mock.base;

    app = await createApp(
      `${CALLERS}
providers:
  sms:
    upstream: ${mockBase}/base
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  llm:
    upstream: ${mockBase}
    allowPrivateNetwork: true
    auth: { type: header, name: authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    timeoutMs: 300
    allowedCallers: [billing, reports]
    allowedPaths: ["/**"]
  down:
    upstream: http://127.0.0.1:1
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  narrow:
    upstream: ${mockBase}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/v1/messages", "/v1/items/*", "/v1/files/**"]
  github:
    upstream: ${mockBase}
    allowPrivateNetwork: true
    auth: { type: header, name: authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    allowedCallers: [billing]
    allowedPaths:
      - { path: "/repos/*/issues", methods: [GET] }
      - { path: "/repos/*/issues/*/comments", methods: [POST] }
`,
      { env: { SMS_KEY: 'sms-secret', LLM_KEY: 'llm-secret' } },
    );
  });

  afterAll(async () => {
    await app?.close();
    await mock?.close();
  });

  /** No credentials at all. */
  const anon = () => request(app.getHttpServer());
  /** The billing caller, token in Authorization; a later .set() can override it. */
  const http = () =>
    request.agent(app.getHttpServer()).set('authorization', `Bearer ${BILLING_TOKEN}`);

  it('adds the provider key and keeps path, query, method and body', async () => {
    const res = await http()
      .post('/sms/v1/messages?to=66812345678')
      .set('content-type', 'application/json')
      .send('{"text":"hi"}')
      .expect(200);

    const echo = res.body as Echo;
    expect(echo.method).toBe('POST');
    expect(echo.url).toBe('/base/v1/messages?to=66812345678');
    expect(echo.headers['x-api-key']).toBe('sms-secret');
    expect(echo.body).toBe('{"text":"hi"}');
    expect(res.headers['x-egress-error']).toBeUndefined();
  });

  it('sends the Host of the upstream, not of the gateway', async () => {
    const res = await http().get('/sms/x').set('host', 'gateway.internal').expect(200);
    expect((res.body as Echo).headers.host).toBe(new URL(mockBase).host);
  });

  it('applies the prefix and replaces the gateway token in Authorization', async () => {
    const res = await http().get('/llm/v1/models').expect(200);
    expect((res.body as Echo).headers.authorization).toBe('Bearer llm-secret');
    expect(JSON.stringify(res.body)).not.toContain(BILLING_TOKEN);
  });

  it('does not add x-forwarded-* headers', async () => {
    const res = await http().get('/sms/x').expect(200);
    const headers = Object.keys((res.body as Echo).headers);
    expect(headers.filter((h) => h.startsWith('x-forwarded'))).toEqual([]);
  });

  it('passes provider status codes through untouched', async () => {
    const res = await http().get('/llm/status/429').expect(429);
    expect(res.headers['x-from']).toBe('mock');
    expect(res.headers['x-egress-error']).toBeUndefined();
  });

  it('streams server-sent events chunk by chunk', async () => {
    const res = await http()
      .get('/llm/stream')
      .buffer(true)
      .parse((response, done) => {
        const arrivals: number[] = [];
        let text = '';
        response.on('data', (chunk: Buffer) => {
          arrivals.push(Date.now());
          text += chunk.toString();
        });
        response.on('end', () => done(null, { text, arrivals }));
      })
      .expect(200);

    const { text, arrivals } = res.body as { text: string; arrivals: number[] };
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(text).toBe('data: chunk-1\n\ndata: chunk-2\n\ndata: chunk-3\n\n');
    // Buffered responses arrive in one piece; streamed ones are spread out.
    expect(arrivals.length).toBeGreaterThan(1);
    expect(arrivals[arrivals.length - 1] - arrivals[0]).toBeGreaterThanOrEqual(50);
  });

  it('strips an x-egress-error header a provider sends on its own response', async () => {
    const res = await http().get('/llm/forged-error').expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers['x-egress-error']).toBeUndefined();
  });

  it('returns 404 unknown_provider for a provider not in the registry', async () => {
    const res = await http().get('/nope/v1').expect(404);
    expect(res.headers['x-egress-error']).toBe('unknown_provider');
    expect(res.body).toEqual({
      error: { code: 'unknown_provider', message: 'unknown provider' },
    });
  });

  it('marks gateway errors as non-sniffable JSON', async () => {
    const res = await http().get('/nope/v1').expect(404);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-type']).toMatch(/^application\/json/);
  });

  it('does not reflect a script tag from the path into the 404 body', async () => {
    const res = await http().get('/<script>alert(1)</script>/x').expect(404);
    expect(res.headers['x-egress-error']).toBe('unknown_provider');
    expect(res.text).not.toContain('<script>');
  });

  it('returns 404 at the root for an authenticated caller', async () => {
    const res = await http().get('/').expect(404);
    expect(res.headers['x-egress-error']).toBe('unknown_provider');
  });

  it('refuses dot segments with 400 invalid_path', async () => {
    const res = await http().get('/sms/%2e%2e/admin').expect(400);
    expect(res.headers['x-egress-error']).toBe('invalid_path');
  });

  it('returns 504 upstream_timeout when the provider goes quiet', async () => {
    const res = await http().get('/llm/slow?ms=1000').expect(504);
    expect(res.headers['x-egress-error']).toBe('upstream_timeout');
  });

  it('returns 502 upstream_unreachable when the provider is down', async () => {
    const res = await http().get('/down/v1').expect(502);
    expect(res.headers['x-egress-error']).toBe('upstream_unreachable');
    expect(JSON.stringify(res.body)).not.toContain('sms-secret');
  });

  it('keeps /healthz for the gateway itself', async () => {
    await http().get('/healthz').expect(200, { status: 'ok' });
  });

  it('refuses to start when a key is missing, naming the env var only', async () => {
    const yaml = `${CALLERS}
providers:
  sms:
    upstream: ${mockBase}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;
    await expect(createApp(yaml, { env: {} })).rejects.toThrow(/env SMS_KEY is not set/);
  });

  it('refuses to start when allowedCallers names an undefined caller', async () => {
    const yaml = `${CALLERS}
providers:
  sms:
    upstream: ${mockBase}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing, ghost]
    allowedPaths: ["/**"]
`;
    await expect(createApp(yaml, { env: { SMS_KEY: 'k' } })).rejects.toThrow(
      /providers\.sms\.allowedCallers\[1\]: "ghost" is not defined under callers/,
    );
  });

  describe('caller authentication', () => {
    const expect401 = async (req: request.Test) => {
      const res = await req.expect(401);
      expect(res.headers['x-egress-error']).toBe('unauthenticated');
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toEqual({
        error: { code: 'unauthenticated', message: 'missing or invalid gateway token' },
      });
      return res;
    };

    it('returns 401 without a token', async () => {
      await expect401(anon().get('/sms/x'));
    });

    it('returns 401 with a wrong token and does not echo it', async () => {
      const res = await expect401(anon().get('/sms/x').set('authorization', 'Bearer egt_wrong'));
      expect(res.text).not.toContain('egt_wrong');
    });

    it('returns 401 for the hash sent as the token', async () => {
      await expect401(
        anon()
          .get('/sms/x')
          .set('authorization', `Bearer ${sha256(BILLING_TOKEN)}`),
      );
    });

    it('returns 401 for a non-Bearer Authorization header', async () => {
      await expect401(anon().get('/sms/x').set('authorization', `Basic ${BILLING_TOKEN}`));
    });

    it('returns 401 when the two headers hold different tokens', async () => {
      await expect401(
        anon()
          .get('/sms/x')
          .set('authorization', `Bearer ${BILLING_TOKEN}`)
          .set('x-egress-token', REPORTS_TOKEN),
      );
    });

    it('accepts the token in Authorization: Bearer', async () => {
      await anon().get('/sms/x').set('authorization', `Bearer ${BILLING_TOKEN}`).expect(200);
    });

    it('accepts the token in x-egress-token', async () => {
      await anon().get('/sms/x').set('x-egress-token', BILLING_TOKEN).expect(200);
    });

    it('accepts x-egress-token next to a non-Bearer Authorization header', async () => {
      await anon()
        .get('/sms/x')
        .set('authorization', 'Basic abc')
        .set('x-egress-token', BILLING_TOKEN)
        .expect(200);
    });

    it('checks the token before the provider, so providers cannot be enumerated', async () => {
      await expect401(anon().get('/nope/v1'));
      await expect401(anon().get('/'));
      await expect401(anon().get('/sms/%2e%2e/admin'));
    });

    it('keeps /healthz open without a token', async () => {
      await anon().get('/healthz').expect(200, { status: 'ok' });
    });
  });

  describe('allowlists', () => {
    const asReports = () => request.agent(app.getHttpServer()).set('x-egress-token', REPORTS_TOKEN);

    it('returns 403 caller_not_allowed for a caller not on the provider', async () => {
      const res = await asReports().get('/sms/x').expect(403);
      expect(res.headers['x-egress-error']).toBe('caller_not_allowed');
      expect(res.body).toEqual({
        error: {
          code: 'caller_not_allowed',
          message: 'caller "reports" may not use provider "sms"',
        },
      });
      // The same caller may use a provider that lists it.
      await asReports().get('/llm/v1/models').expect(200);
    });

    it('returns 404 before 403 for an unknown provider', async () => {
      const res = await asReports().get('/nope/x').expect(404);
      expect(res.headers['x-egress-error']).toBe('unknown_provider');
    });

    it('returns 403 path_not_allowed for a path outside allowedPaths', async () => {
      const res = await http().get('/narrow/v1/other').expect(403);
      expect(res.headers['x-egress-error']).toBe('path_not_allowed');
      expect(res.body).toEqual({
        error: { code: 'path_not_allowed', message: 'path not allowed for provider "narrow"' },
      });
    });

    it.each([
      ['/narrow/v1/messages', '/v1/messages'],
      ['/narrow/v1/messages?to=1', '/v1/messages?to=1'],
      ['/narrow/v1/items/42', '/v1/items/42'],
      ['/narrow/v1/files', '/v1/files'],
      ['/narrow/v1/files/a/b.txt', '/v1/files/a/b.txt'],
    ])('allows %s', async (path, upstreamUrl) => {
      const res = await http().get(path).expect(200);
      expect((res.body as Echo).url).toBe(upstreamUrl);
    });

    it.each([
      '/narrow',
      '/narrow/',
      '/narrow/v1',
      '/narrow/V1/messages',
      '/narrow/v1/messages/',
      '/narrow/v1/messages/x',
      '/narrow/v1/%6Dessages',
      '/narrow/v1/items',
      '/narrow/v1/items/',
      '/narrow/v1/items/42/x',
      '/narrow/v1/filesX',
      '/narrow/other?p=/v1/messages',
    ])('refuses %s', async (path) => {
      const res = await http().get(path).expect(403);
      expect(res.headers['x-egress-error']).toBe('path_not_allowed');
    });

    describe('method rules', () => {
      it('allows GET on a rule limited to GET, and HEAD with it', async () => {
        const res = await http().get('/github/repos/o/issues?state=open').expect(200);
        expect((res.body as Echo).url).toBe('/repos/o/issues?state=open');
        await http().head('/github/repos/o/issues').expect(200);
      });

      it.each(['post', 'put', 'patch', 'delete'] as const)(
        'refuses %s with 403 method_not_allowed, and the provider is never contacted',
        async (verb) => {
          const before = mock.hits.length;
          const res = await http()[verb]('/github/repos/o/issues').send('{}').expect(403);
          expect(res.headers['x-egress-error']).toBe('method_not_allowed');
          // Neither the path nor the method is echoed.
          expect(res.body).toEqual({
            error: {
              code: 'method_not_allowed',
              message: 'method not allowed for this path on provider "github"',
            },
          });
          expect(mock.hits.length).toBe(before);
        },
      );

      it('allows POST only where a rule lists it', async () => {
        await http().post('/github/repos/o/issues/7/comments').send('{}').expect(200);
        const before = mock.hits.length;
        const res = await http().get('/github/repos/o/issues/7/comments').expect(403);
        expect(res.headers['x-egress-error']).toBe('method_not_allowed');
        expect(mock.hits.length).toBe(before);
      });

      it('keeps path_not_allowed when no pattern matches, whatever the method', async () => {
        for (const verb of ['get', 'post'] as const) {
          const res = await http()[verb]('/github/repos/o/pulls').expect(403);
          expect(res.headers['x-egress-error']).toBe('path_not_allowed');
        }
      });

      it('a plain string entry still allows any method', async () => {
        for (const verb of ['get', 'post', 'put', 'patch', 'delete'] as const) {
          await http()[verb]('/narrow/v1/messages').send('{}').expect(200);
        }
      });
    });

    it('"/**" allows every path, including the root', async () => {
      const root = await http().get('/sms').expect(200);
      expect((root.body as Echo).url).toBe('/base/');
      const deep = await http().get('/sms/a/b/c?d=1').expect(200);
      expect((deep.body as Echo).url).toBe('/base/a/b/c?d=1');
    });
  });

  describe('header stripping', () => {
    const sendAll = (path: string) =>
      anon()
        .get(path)
        .set('authorization', `Bearer ${BILLING_TOKEN}`)
        .set('x-egress-token', BILLING_TOKEN)
        .set('proxy-authorization', 'Basic cHJveHk6c2VjcmV0')
        .set('cookie', 'session=abc')
        .set('x-keep-me', 'yes')
        .expect(200);

    it('drops caller credentials before forwarding', async () => {
      const { headers } = (await sendAll('/sms/x')).body as Echo;
      expect(headers.authorization).toBeUndefined();
      expect(headers['x-egress-token']).toBeUndefined();
      expect(headers['proxy-authorization']).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
      expect(headers['x-api-key']).toBe('sms-secret');
      expect(headers['x-keep-me']).toBe('yes');
    });

    it('leaves only the provider key in Authorization when the provider uses it', async () => {
      const res = await sendAll('/llm/v1/models');
      const { headers } = res.body as Echo;
      expect(headers.authorization).toBe('Bearer llm-secret');
      expect(headers['x-egress-token']).toBeUndefined();
      expect(headers['proxy-authorization']).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
      expect(res.text).not.toContain(BILLING_TOKEN);
    });
  });
});

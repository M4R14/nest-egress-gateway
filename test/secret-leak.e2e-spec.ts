import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { EnvKeyProvider } from '../src/keys/env-key-provider';
import { type KeyProvider, KeyUnavailableError } from '../src/keys/key-provider';
import type { KeyRef } from '../src/registry/provider-config';
import { AuditLogger } from '../src/audit/audit-logger';
import {
  BILLING_TOKEN,
  CALLERS,
  CapturingLogger,
  createApp,
  type Mock,
  REPORTS_TOKEN,
  sha256,
  startMock,
  waitFor,
} from './support';

/** Distinctive values, so a match in the output can only be a leak. */
const KEYS = {
  SMS_KEY: 'leak-sms-key-Zq81mT',
  LLM_KEY: 'leak-llm-key-Xr42pV',
  BLOCKED_KEY: 'leak-blocked-key-Pw13nB',
  DOWN_KEY: 'leak-down-key-Lm77cK',
  NARROW_KEY: 'leak-narrow-key-Jd09sH',
  VAULT_KEY: 'leak-vault-key-Qa55rY',
  READONLY_KEY: 'leak-readonly-key-Hf28tU',
};
const WRONG_TOKEN = 'egt_wrong_token_Vb63kE';
const SECRETS = [
  ...Object.values(KEYS),
  BILLING_TOKEN,
  REPORTS_TOKEN,
  WRONG_TOKEN,
  sha256(BILLING_TOKEN),
  sha256(REPORTS_TOKEN),
];

/** Env keys for every provider, except one whose secret store "fails" at request time. */
class FailingKeyProvider implements KeyProvider {
  private readonly env = new EnvKeyProvider(KEYS);
  verify(refs: readonly KeyRef[]): Promise<void> {
    return this.env.verify(refs);
  }
  getKey(ref: KeyRef): Promise<string> {
    if (ref.env === 'VAULT_KEY') {
      return Promise.reject(new KeyUnavailableError('secret store timed out'));
    }
    return this.env.getKey(ref);
  }
}

describe('no secrets in output (e2e)', () => {
  let mock: Mock;
  let app: NestExpressApplication;
  const logs = new CapturingLogger();
  const written: string[] = [];
  const errorResponses: string[] = [];
  /** Full text of provider echoes, where the provider's own key may legitimately appear. */
  const providerEchoes: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  /** Records everything written to stdout and stderr, and keeps it off the terminal. */
  function captureStreams() {
    const capture = (chunk: unknown): boolean => {
      written.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      return true;
    };
    process.stdout.write = capture;
    process.stderr.write = capture;
  }

  function restoreStreams() {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
  }

  beforeAll(async () => {
    mock = await startMock();
    const yaml = `gateway:
  callerTokenHeaders: [authorization, x-egress-token, x-api-key]
${CALLERS}
providers:
  sms:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  llm:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    timeoutMs: 200
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  blocked:
    upstream: http://localhost:${mock.port}
    auth: { type: header, name: x-api-key, key: { env: BLOCKED_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
  down:
    upstream: http://127.0.0.1:1
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: DOWN_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
    circuitBreaker: { volumeThreshold: 2, resetTimeoutMs: 60000 }
  narrow:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: NARROW_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/v1/only"]
  readonly:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: READONLY_KEY } }
    allowedCallers: [billing]
    allowedPaths:
      - { path: "/v1/items", methods: [GET] }
  vault:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: VAULT_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;
    captureStreams();
    try {
      app = await createApp(yaml, {
        keyProvider: new FailingKeyProvider(),
        // The real default: JSON lines on process.stdout, captured above.
        auditLogger: new AuditLogger(),
        logger: logs,
      });
    } catch (err) {
      restoreStreams();
      throw err;
    }
  });

  afterAll(async () => {
    restoreStreams();
    await app?.close();
    await mock?.close();
  });

  const asBilling = () =>
    request.agent(app.getHttpServer()).set('authorization', `Bearer ${BILLING_TOKEN}`);

  /** Expects a gateway error and keeps its full text (body and headers) for the leak check. */
  async function expectGatewayError(req: request.Test, status: number, code: string) {
    const res = await req;
    errorResponses.push(res.text, JSON.stringify(res.headers));
    expect(res.status).toBe(status);
    expect(res.headers['x-egress-error']).toBe(code);
  }

  it('runs every outcome', async () => {
    // Success, with a token in the query to show the audit log drops queries.
    await asBilling().get(`/sms/v1/messages?leaked=${BILLING_TOKEN}`).expect(200);
    await request(app.getHttpServer())
      .post('/llm/v1/chat')
      .set('x-egress-token', BILLING_TOKEN)
      .send('{"prompt":"hi"}')
      .expect(200);

    // The token in a custom header, to a provider that does not overwrite x-api-key itself.
    const viaApiKey = await request(app.getHttpServer())
      .post('/llm/v1/chat')
      .set('x-api-key', BILLING_TOKEN)
      .send('{"text":"hi"}')
      .expect(200);
    providerEchoes.push(viaApiKey.text);

    await expectGatewayError(
      request(app.getHttpServer()).get('/sms/v1').set('authorization', `Bearer ${WRONG_TOKEN}`),
      401,
      'unauthenticated',
    );
    await expectGatewayError(
      request(app.getHttpServer()).get('/sms/v1').set('x-api-key', WRONG_TOKEN),
      401,
      'unauthenticated',
    );
    await expectGatewayError(
      request(app.getHttpServer())
        .get('/sms/v1')
        .set('x-api-key', BILLING_TOKEN)
        .set('x-egress-token', WRONG_TOKEN),
      401,
      'unauthenticated',
    );
    await expectGatewayError(asBilling().get('/nope/v1'), 404, 'unknown_provider');
    await expectGatewayError(
      request(app.getHttpServer()).get('/sms/v1').set('x-egress-token', REPORTS_TOKEN),
      403,
      'caller_not_allowed',
    );
    await expectGatewayError(asBilling().get('/narrow/v1/other'), 403, 'path_not_allowed');
    await expectGatewayError(asBilling().post('/readonly/v1/items'), 403, 'method_not_allowed');
    await expectGatewayError(asBilling().get('/blocked/v1'), 502, 'upstream_blocked');
    await expectGatewayError(asBilling().get('/down/v1'), 502, 'upstream_unreachable');
    await expectGatewayError(asBilling().get('/down/v1'), 502, 'upstream_unreachable');
    await expectGatewayError(asBilling().get('/down/v1'), 503, 'upstream_circuit_open');
    await expectGatewayError(asBilling().get('/llm/slow?ms=1000'), 504, 'upstream_timeout');
    await expectGatewayError(asBilling().get('/vault/v1'), 503, 'key_unavailable');

    // 16 requests, 16 audit lines; wait for the last ones to land.
    await waitFor(() =>
      written
        .join('')
        .split('\n')
        .filter((l) => l.includes('"requestId"')).length >= 16
        ? true
        : undefined,
    );
  });

  it('captured the output it is checking', () => {
    const output = written.join('') + logs.lines.join('\n');
    // Sanity: the capture saw audit lines and the gateway's own warnings.
    expect(output).toContain('"egressError":"upstream_timeout"');
    expect(output).toContain('provider "blocked" blocked: resolved to a loopback address');
    expect(output).toContain('provider "down" circuit opened');
    expect(output).toContain('provider "llm" timed out');
    expect(output).toContain('key for provider "vault" unavailable');
    expect(errorResponses.length).toBe(26);
    expect(providerEchoes.length).toBe(1);
  });

  it.each(SECRETS.map((secret) => [secret]))(
    'never writes %s to stdout, stderr or the Nest logger',
    (secret) => {
      expect(written.join('')).not.toContain(secret);
      expect(logs.lines.join('\n')).not.toContain(secret);
    },
  );

  it.each(SECRETS.map((secret) => [secret]))('never returns %s in a gateway error', (secret) => {
    for (const text of errorResponses) expect(text).not.toContain(secret);
  });

  it.each([BILLING_TOKEN, REPORTS_TOKEN, WRONG_TOKEN, sha256(BILLING_TOKEN)].map((t) => [t]))(
    'never forwards %s to the provider, even from a custom token header',
    (token) => {
      for (const text of providerEchoes) expect(text).not.toContain(token);
    },
  );
});

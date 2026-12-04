import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { EnvKeyProvider } from '../src/keys/env-key-provider';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createMockProvider } = require('../mock-provider/server.js') as {
  createMockProvider: () => Server;
};

type Echo = { method: string; url: string; headers: Record<string, string>; body: string };

describe('egress proxy (e2e)', () => {
  let mock: Server;
  let app: NestExpressApplication;
  let mockBase: string;

  async function createApp(yaml: string, env: NodeJS.ProcessEnv) {
    const dir = mkdtempSync(join(tmpdir(), 'egress-'));
    const configPath = join(dir, 'providers.yaml');
    writeFileSync(configPath, yaml);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot({ configPath, keyProvider: new EnvKeyProvider(env) })],
    }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    configureApp(nest);
    await nest.init();
    return nest;
  }

  beforeAll(async () => {
    mock = createMockProvider();
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
    mockBase = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;

    app = await createApp(
      `
providers:
  sms:
    upstream: ${mockBase}/base
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
  llm:
    upstream: ${mockBase}
    auth: { type: header, name: authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    timeoutMs: 300
  down:
    upstream: http://127.0.0.1:1
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
`,
      { SMS_KEY: 'sms-secret', LLM_KEY: 'llm-secret' },
    );
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => mock.close(resolve));
  });

  const http = () => request(app.getHttpServer());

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

  it('applies the prefix and overwrites a caller-sent header of the same name', async () => {
    const res = await http().get('/llm/v1/models').set('authorization', 'Bearer caller-token');
    expect((res.body as Echo).headers.authorization).toBe('Bearer llm-secret');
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

  it('returns 404 unknown_provider for a provider not in the registry', async () => {
    const res = await http().get('/nope/v1').expect(404);
    expect(res.headers['x-egress-error']).toBe('unknown_provider');
    expect(res.body).toEqual({
      error: { code: 'unknown_provider', message: 'unknown provider "nope"' },
    });
  });

  it('returns 404 at the root', async () => {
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
    const yaml = `
providers:
  sms:
    upstream: ${mockBase}
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
`;
    await expect(createApp(yaml, {})).rejects.toThrow(/env SMS_KEY is not set/);
  });
});

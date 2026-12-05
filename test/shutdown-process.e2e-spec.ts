import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AuditEntry } from '../src/audit/audit-logger';
import { type Mock, sha256, startMock, waitFor } from './support';

// The real process: built JavaScript, real signal, real exit. Nest's own
// signal handling (enableShutdownHooks in main.ts) only runs here.

const ROOT = resolve(__dirname, '..');
const DEMO_TOKEN = 'egt_demo_not_secret';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolvePort(port));
    });
  });

describe('graceful shutdown of the built process (e2e)', () => {
  let mock: Mock;
  let workDir: string;
  let port: number;
  let child: ChildProcess;
  let output = '';
  const exited = { at: 0, code: null as number | null, signal: null as NodeJS.Signals | null };
  let exitPromise: Promise<void>;

  const get = (path: string, token: string | null = DEMO_TOKEN) =>
    new Promise<Reply>((resolveReply, reject) => {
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
          res.on('end', () =>
            resolveReply({ status: res.statusCode ?? 0, headers: res.headers, body }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });

  const auditLines = (): AuditEntry[] =>
    output
      .split('\n')
      .filter((line) => line.startsWith('{"ts"'))
      .map((line) => JSON.parse(line) as AuditEntry);

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'egress-process-'));
    // Compile into a temp directory: the test never depends on, or touches, a stale dist/.
    const outDir = join(workDir, 'dist');
    execFileSync(
      process.execPath,
      [
        require.resolve('typescript/bin/tsc'),
        '-p',
        join(ROOT, 'tsconfig.build.json'),
        '--outDir',
        outDir,
        '--incremental',
        'false',
        '--declaration',
        'false',
        '--sourceMap',
        'false',
      ],
      { cwd: ROOT, stdio: 'pipe' },
    );

    mock = await startMock();
    port = await freePort();
    // The demo caller of config/providers.example.yaml, pointed at the local mock.
    const example = readFileSync(join(ROOT, 'config/providers.example.yaml'), 'utf8');
    expect(example).toContain(sha256(DEMO_TOKEN));
    const configPath = join(workDir, 'providers.yaml');
    writeFileSync(
      configPath,
      `callers:
  demo-service:
    tokenSha256: "${sha256(DEMO_TOKEN)}"
providers:
  mock:
    upstream: ${mock.base}
    allowPrivateNetwork: true
    auth: { type: header, name: x-api-key, key: { env: MOCK_API_KEY } }
    allowedCallers: [demo-service]
    allowedPaths: ["/**"]
`,
    );

    child = spawn(process.execPath, [join(outDir, 'main.js')], {
      cwd: workDir,
      env: {
        ...process.env,
        EGRESS_CONFIG: configPath,
        PORT: String(port),
        MOCK_API_KEY: 'mock-key-not-secret',
        // The compiled files live outside the project, so point Node at its modules.
        NODE_PATH: join(ROOT, 'node_modules'),
        EGRESS_SHUTDOWN_DELAY_MS: '',
        EGRESS_SHUTDOWN_GRACE_MS: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    exitPromise = new Promise<void>((resolveExit) => {
      child.once('exit', (code, signal) => {
        Object.assign(exited, { at: Date.now(), code, signal });
        resolveExit();
      });
    });

    // Ready when /healthz answers.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const ready = await get('/healthz', null).then(
        (r) => r.status === 200,
        () => false,
      );
      if (ready) break;
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`gateway did not start:\n${output}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 120_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await mock?.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('finishes a slow request after SIGTERM, drains /healthz, refuses new work, then exits', async () => {
    const started = Date.now();
    const slow = get('/mock/slow?ms=3000');
    await waitFor(() => mock.hits.find((h) => h === '/slow?ms=3000'));
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() - started)));
    child.kill('SIGTERM');

    // While the slow request runs: draining, and refusing new proxied requests.
    // The signal arrives asynchronously: poll until the gateway reports draining.
    let health = await get('/healthz', null);
    for (let i = 0; i < 40 && health.status === 200; i++) {
      await new Promise((r) => setTimeout(r, 25));
      health = await get('/healthz', null);
    }
    expect(health.status).toBe(503);
    expect(JSON.parse(health.body)).toEqual({ status: 'draining' });
    const refused = await get('/mock/anything');
    expect(refused.status).toBe(503);
    expect(refused.headers['x-egress-error']).toBe('shutting_down');
    expect(refused.headers.connection).toBe('close');

    const reply = await slow;
    const answeredAt = Date.now();
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ waited: 3000 });
    expect(answeredAt - started).toBeGreaterThanOrEqual(2900);

    // The process leaves only after the request is answered, and not much later.
    await exitPromise;
    expect(exited.at).toBeGreaterThanOrEqual(answeredAt - 50);
    expect(exited.at - answeredAt).toBeLessThan(3000);
    // Nest ends the process by re-sending the signal once it is done.
    expect(exited.signal === 'SIGTERM' || exited.code === 0).toBe(true);

    const lines = auditLines();
    expect(lines.find((l) => l.path === '/mock/slow')).toMatchObject({
      caller: 'demo-service',
      provider: 'mock',
      status: 200,
      egressError: null,
      aborted: false,
    });
    expect(lines.find((l) => l.path === '/mock/anything')).toMatchObject({
      status: 503,
      egressError: 'shutting_down',
      aborted: false,
    });
    expect(output).not.toContain('mock-key-not-secret');
    expect(output).not.toContain(DEMO_TOKEN);
  }, 30_000);
});

import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoggerService, Provider } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { type AuditEntry, AuditLogger } from '../src/audit/audit-logger';
import { EnvKeyProvider } from '../src/keys/env-key-provider';
import type { KeyProvider } from '../src/keys/key-provider';
import type { ShutdownOptions } from '../src/shutdown/shutdown.options';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createMockProvider } = require('../mock-provider/server.js') as {
  createMockProvider: () => Server;
};

export type Echo = { method: string; url: string; headers: Record<string, string>; body: string };

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const BILLING_TOKEN = 'egt_billing_e2e_token';
export const REPORTS_TOKEN = 'egt_reports_e2e_token';
export const CALLERS = `
callers:
  billing:
    tokenSha256: "${sha256(BILLING_TOKEN)}"
  reports:
    tokenSha256: "${sha256(REPORTS_TOKEN)}"
`;

export interface Mock {
  server: Server;
  /** http://127.0.0.1:<port> */
  base: string;
  port: number;
  /** URL of every request the mock received, in order. */
  hits: string[];
  close(): Promise<void>;
}

export async function startMock(): Promise<Mock> {
  const server = createMockProvider();
  const hits: string[] = [];
  server.on('request', (req: { url: string }) => hits.push(req.url));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    base: `http://127.0.0.1:${port}`,
    port,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface AppSetup {
  env?: NodeJS.ProcessEnv;
  keyProvider?: KeyProvider;
  auditLogger?: AuditLogger;
  /** Defaults to no Nest logging at all. Nest's logger is global: the last app created wins. */
  logger?: LoggerService | false;
  /** Shutdown timings; tests pass small numbers. Defaults to no delay and the 25 s grace. */
  shutdown?: Partial<ShutdownOptions>;
  /** Extra providers in the root test module, for example one that records lifecycle hooks. */
  providers?: Provider[];
}

export async function createApp(yaml: string, setup: AppSetup = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'egress-'));
  const configPath = join(dir, 'providers.yaml');
  writeFileSync(configPath, yaml);
  const logger = setup.logger ?? false;
  const builder = Test.createTestingModule({
    imports: [
      AppModule.forRoot({
        configPath,
        keyProvider: setup.keyProvider ?? new EnvKeyProvider(setup.env ?? {}),
        auditLogger: setup.auditLogger ?? captureAudit().logger,
        shutdown: setup.shutdown,
      }),
    ],
    providers: setup.providers ?? [],
  });
  if (logger) builder.setLogger(logger);
  const moduleRef = await builder.compile();
  const nest = moduleRef.createNestApplication<NestExpressApplication>({
    bodyParser: false,
    logger,
  });
  configureApp(nest);
  await nest.init();
  return nest;
}

/** An AuditLogger that keeps parsed entries instead of writing to stdout. */
export function captureAudit() {
  const entries: AuditEntry[] = [];
  const logger = new AuditLogger();
  logger.sink = (line) => entries.push(JSON.parse(line) as AuditEntry);
  return { logger, entries };
}

/** A Nest logger that records every message and its parameters as text. */
export class CapturingLogger implements LoggerService {
  readonly lines: string[] = [];
  private record(level: string, message: unknown, params: unknown[]) {
    this.lines.push([level, message, ...params].map((part) => String(part)).join(' '));
  }
  log(message: unknown, ...params: unknown[]) {
    this.record('log', message, params);
  }
  error(message: unknown, ...params: unknown[]) {
    this.record('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]) {
    this.record('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]) {
    this.record('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]) {
    this.record('verbose', message, params);
  }
  fatal(message: unknown, ...params: unknown[]) {
    this.record('fatal', message, params);
  }
}

/** Polls until `find` returns a value, for events that land just after the response. */
export async function waitFor<T>(find: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

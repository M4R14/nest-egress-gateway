import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { RegistryError } from './load-registry';
import { RegistryService } from './registry.service';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const yaml = `
callers:
  billing:
    tokenSha256: "${sha256('egt_billing')}"
providers:
  sms:
    upstream: https://api.sms.example.com/v1/
    auth: { type: header, name: x-api-key, key: { env: SMS_API_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/messages"]
  llm:
    upstream: https://api.llm.example.com
    auth: { type: header, name: authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;

function configFile(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'registry-service-')), 'providers.yaml');
  writeFileSync(path, text);
  return path;
}

describe('RegistryService', () => {
  let service: RegistryService;

  beforeAll(() => {
    // The startup log line is not under test here.
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    service = new RegistryService({ configPath: configFile(yaml) });
  });
  afterAll(() => jest.restoreAllMocks());

  it('finds a provider by name', () => {
    expect(service.findProvider('sms')?.name).toBe('sms');
    expect(service.findProvider('llm')?.upstream.host).toBe('api.llm.example.com');
  });

  it('returns undefined for an unknown provider', () => {
    expect(service.findProvider('nope')).toBeUndefined();
  });

  it('does not treat object prototype names as providers', () => {
    expect(service.findProvider('constructor')).toBeUndefined();
    expect(service.findProvider('__proto__')).toBeUndefined();
  });

  it('lists every provider and caller', () => {
    expect(service.providers.map((p) => p.name)).toEqual(['sms', 'llm']);
    expect([...service.callers.keys()]).toEqual(['billing']);
  });

  it('fails at construction on an invalid config', () => {
    expect(() => new RegistryService({ configPath: configFile('providers: {}') })).toThrow(
      RegistryError,
    );
  });

  it('fails at construction when the file is missing', () => {
    expect(() => new RegistryService({ configPath: '/nonexistent/providers.yaml' })).toThrow(
      /cannot read/,
    );
  });
});

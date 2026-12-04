import { parseRegistry, RegistryError } from './load-registry';

const valid = `
providers:
  sms:
    upstream: https://api.sms.example.com/v1/
    auth: { type: header, name: x-api-key, key: { env: SMS_API_KEY } }
  llm:
    upstream: https://api.llm.example.com
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    timeoutMs: 120000
`;

describe('parseRegistry', () => {
  it('loads providers and applies defaults', () => {
    const registry = parseRegistry(valid);
    const sms = registry.get('sms')!;
    expect(sms.name).toBe('sms');
    expect(sms.upstream.toString()).toBe('https://api.sms.example.com/v1');
    expect(sms.auth.prefix).toBe('');
    expect(sms.timeoutMs).toBe(30_000);
    expect(registry.get('llm')!.auth.prefix).toBe('Bearer ');
    expect(registry.get('llm')!.timeoutMs).toBe(120_000);
  });

  it.each([
    ['broken YAML', 'providers: [', /invalid YAML/],
    ['no providers', 'providers: {}', /at least one provider/],
    [
      'providers as a list',
      'providers:\n  - upstream: https://a.example.com',
      /providers: .*object/,
    ],
    ['unknown field', valid.replace('timeoutMs: 120000', 'timeout: 1'), /should not exist/],
    ['upper-case name', valid.replace('sms:', 'SMS:'), /lowercase/],
    ['reserved name', valid.replace('sms:', 'healthz:'), /reserved/],
    ['ftp upstream', valid.replace('https://api.sms', 'ftp://api.sms'), /http or https/],
    [
      'credentials in upstream',
      valid.replace('https://api.sms', 'https://u:p@api.sms'),
      /credentials/,
    ],
    ['query in upstream', valid.replace('/v1/', '/v1?k=1'), /query/],
    ['host header for auth', valid.replace('name: x-api-key', 'name: Host'), /cannot be used/],
    ['bad header name', valid.replace('name: x-api-key', 'name: "x api"'), /header name/],
    ['line break in prefix', valid.replace('"Bearer "', '"Bearer\\r\\nX: 1"'), /line breaks/],
    ['lower-case env name', valid.replace('SMS_API_KEY', 'sms_key'), /UPPER_SNAKE_CASE/],
  ])('rejects %s', (_label, yaml, message) => {
    expect(() => parseRegistry(yaml)).toThrow(RegistryError);
    expect(() => parseRegistry(yaml)).toThrow(message);
  });
});

import { createHash } from 'node:crypto';
import { parseRegistry, RegistryError } from './load-registry';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const BILLING_HASH = sha256('egt_billing');
const REPORTS_HASH = sha256('egt_reports');

const valid = `
callers:
  billing:
    tokenSha256: "${BILLING_HASH}"
  reports:
    tokenSha256: "${REPORTS_HASH}"
providers:
  sms:
    upstream: https://api.sms.example.com/v1/
    auth: { type: header, name: x-api-key, key: { env: SMS_API_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/messages", "/status/*"]
  llm:
    upstream: https://api.llm.example.com
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: LLM_KEY } }
    timeoutMs: 120000
    allowedCallers: [billing, reports]
    allowedPaths: ["/**"]
`;

function rejects(yaml: string, ...messages: RegExp[]) {
  let error: unknown;
  try {
    parseRegistry(yaml);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(RegistryError);
  for (const message of messages) expect((error as Error).message).toMatch(message);
}

describe('parseRegistry', () => {
  it('loads providers and applies defaults', () => {
    const { providers } = parseRegistry(valid);
    const sms = providers.get('sms')!;
    expect(sms.name).toBe('sms');
    expect(sms.upstream.toString()).toBe('https://api.sms.example.com/v1');
    expect(sms.auth.prefix).toBe('');
    expect(sms.timeoutMs).toBe(30_000);
    expect(providers.get('llm')!.auth.prefix).toBe('Bearer ');
    expect(providers.get('llm')!.timeoutMs).toBe(120_000);
  });

  it('loads callers and allowlists', () => {
    const { callers, providers } = parseRegistry(valid);
    expect([...callers.values()]).toEqual([
      { name: 'billing', tokenSha256: BILLING_HASH },
      { name: 'reports', tokenSha256: REPORTS_HASH },
    ]);
    expect([...providers.get('sms')!.allowedCallers]).toEqual(['billing']);
    expect(providers.get('sms')!.allowedPaths).toEqual(['/messages', '/status/*']);
    expect([...providers.get('llm')!.allowedCallers]).toEqual(['billing', 'reports']);
    expect(providers.get('llm')!.allowedPaths).toEqual(['/**']);
  });

  it.each([
    ['broken YAML', 'providers: [', /invalid YAML/],
    ['no providers', valid.replace(/providers:[\s\S]*/, 'providers: {}'), /at least one provider/],
    [
      'providers as a list',
      valid.replace(/providers:[\s\S]*/, 'providers:\n  - upstream: https://a.example.com'),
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
    rejects(yaml, message);
  });

  describe('callers', () => {
    it.each([
      [
        'missing callers',
        valid.replace(/callers:[\s\S]*?providers:/, 'providers:'),
        /callers: at least one caller is required/,
      ],
      [
        'empty callers',
        valid.replace(/callers:[\s\S]*?providers:/, 'callers: {}\nproviders:'),
        /at least one caller is required/,
      ],
      [
        'callers as a list',
        valid.replace(/callers:[\s\S]*?providers:/, 'callers: [billing]\nproviders:'),
        /callers: .*object/,
      ],
      [
        'upper-case caller name',
        valid.replace('  billing:\n', '  Billing:\n'),
        /callers\.Billing: .*lowercase/,
      ],
      [
        'caller as a string',
        valid.replace(/ {2}reports:\n.*\n/, '  reports: abc\n'),
        /callers\.reports: must be an object/,
      ],
      [
        'missing hash',
        valid.replace(`tokenSha256: "${REPORTS_HASH}"`, 'x: 1'),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'short hash',
        valid.replace(REPORTS_HASH, REPORTS_HASH.slice(1)),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'upper-case hash',
        valid.replace(REPORTS_HASH, REPORTS_HASH.toUpperCase()),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'a raw token as hash',
        valid.replace(REPORTS_HASH, 'egt_reports'),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'hash as a number',
        valid.replace(`"${REPORTS_HASH}"`, '12345'),
        /callers\.reports\.tokenSha256/,
      ],
      [
        'duplicate hash',
        valid.replace(REPORTS_HASH, BILLING_HASH),
        /callers\.reports\.tokenSha256: same token hash as caller "billing"/,
      ],
      [
        'unknown caller field',
        valid.replace(
          `tokenSha256: "${REPORTS_HASH}"`,
          `tokenSha256: "${REPORTS_HASH}"\n    token: x`,
        ),
        /callers\.reports\.token: .*should not exist/,
      ],
    ])('rejects %s', (_label, yaml, message) => {
      rejects(yaml, message);
    });
  });

  describe('allowedCallers and allowedPaths', () => {
    it.each([
      [
        'missing allowedCallers',
        valid.replace('    allowedCallers: [billing]\n', ''),
        /providers\.sms\.allowedCallers: .*array/,
      ],
      [
        'empty allowedCallers',
        valid.replace('allowedCallers: [billing]\n', 'allowedCallers: []\n'),
        /providers\.sms\.allowedCallers: at least one caller is required/,
      ],
      [
        'allowedCallers as a string',
        valid.replace('allowedCallers: [billing]\n', 'allowedCallers: billing\n'),
        /providers\.sms\.allowedCallers: .*array/,
      ],
      [
        'unknown caller',
        valid.replace('allowedCallers: [billing]\n', 'allowedCallers: [billing, nobody]\n'),
        /providers\.sms\.allowedCallers\[1\]: "nobody" is not defined under callers/,
      ],
      [
        'duplicate caller',
        valid.replace('allowedCallers: [billing]\n', 'allowedCallers: [billing, billing]\n'),
        /providers\.sms\.allowedCallers: must not contain duplicates/,
      ],
      [
        'non-string caller',
        valid.replace('allowedCallers: [billing]\n', 'allowedCallers: [1]\n'),
        /providers\.sms\.allowedCallers: .*string/,
      ],
      [
        'missing allowedPaths',
        valid.replace('    allowedPaths: ["/**"]\n', ''),
        /providers\.llm\.allowedPaths: .*array/,
      ],
      [
        'empty allowedPaths',
        valid.replace('allowedPaths: ["/**"]', 'allowedPaths: []'),
        /providers\.llm\.allowedPaths: at least one path pattern is required; use "\/\*\*"/,
      ],
      [
        'duplicate path',
        valid.replace('allowedPaths: ["/**"]', 'allowedPaths: ["/**", "/**"]'),
        /providers\.llm\.allowedPaths: must not contain duplicates/,
      ],
      [
        'non-string path',
        valid.replace('allowedPaths: ["/**"]', 'allowedPaths: [7]'),
        /providers\.llm\.allowedPaths: .*string/,
      ],
      [
        'relative path',
        valid.replace('"/status/*"', '"status/*"'),
        /providers\.sms\.allowedPaths\[1\]: "status\/\*": must start with/,
      ],
      [
        'dot segment',
        valid.replace('"/status/*"', '"/status/../admin"'),
        /allowedPaths\[1\]: .*"\." or "\.\."/,
      ],
      [
        '"**" in the middle',
        valid.replace('"/status/*"', '"/**/admin"'),
        /allowedPaths\[1\]: .*last segment/,
      ],
      [
        'partial wildcard',
        valid.replace('"/status/*"', '"/status/a*"'),
        /allowedPaths\[1\]: .*whole segments/,
      ],
      [
        'query in path',
        valid.replace('"/status/*"', '"/status?x=1"'),
        /allowedPaths\[1\]: .*may only use/,
      ],
      [
        'trailing slash',
        valid.replace('"/status/*"', '"/status/"'),
        /allowedPaths\[1\]: .*empty segments/,
      ],
      ['bare root', valid.replace('"/status/*"', '"/"'), /allowedPaths\[1\]: .*use "\/\*\*"/],
    ])('rejects %s', (_label, yaml, message) => {
      rejects(yaml, message);
    });
  });

  it('lists every problem at once', () => {
    const yaml = valid
      .replace(REPORTS_HASH, 'bad')
      .replace('allowedCallers: [billing]\n', 'allowedCallers: [ghost]\n')
      .replace('allowedPaths: ["/**"]', 'allowedPaths: ["nope"]');
    rejects(
      yaml,
      /callers\.reports\.tokenSha256/,
      /providers\.sms\.allowedCallers\[0\]: "ghost"/,
      /providers\.llm\.allowedPaths\[0\]: "nope"/,
    );
  });

  it('never puts a hash in an error message', () => {
    const yaml = valid.replace(REPORTS_HASH, BILLING_HASH);
    expect(() => parseRegistry(yaml)).toThrow(RegistryError);
    expect(() => parseRegistry(yaml)).not.toThrow(BILLING_HASH);
  });
});

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadRegistry, parseRegistry, RegistryError } from './load-registry';
import { DEFAULT_CALLER_TOKEN_HEADERS, DEFAULT_RATE_LIMIT } from './provider-config';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// Escape every regex metacharacter, not just dots, so a reason like "[::1]" stays literal.
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BILLING_HASH = sha256('egt_billing');
const REPORTS_HASH = sha256('egt_reports');

/** n distinct, valid hashes, each quoted for YAML. */
const manyHashes = (n: number) => Array.from({ length: n }, (_, i) => `"${sha256(`many-${i}`)}"`);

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
    expect(sms.allowPrivateNetwork).toBe(false);
    expect(sms.circuitBreaker).toEqual({
      errorThresholdPercentage: 50,
      volumeThreshold: 5,
      rollingCountTimeoutMs: 10_000,
      resetTimeoutMs: 30_000,
    });
  });

  it('loads callers and allowlists', () => {
    const { callers, providers } = parseRegistry(valid);
    expect([...callers.values()]).toEqual([
      { name: 'billing', tokenSha256: [BILLING_HASH] },
      { name: 'reports', tokenSha256: [REPORTS_HASH] },
    ]);
    expect([...providers.get('sms')!.allowedCallers]).toEqual(['billing']);
    expect(providers.get('sms')!.allowedPaths).toEqual(['/messages', '/status/*']);
    expect([...providers.get('llm')!.allowedCallers]).toEqual(['billing', 'reports']);
    expect(providers.get('llm')!.allowedPaths).toEqual(['/**']);
  });

  describe('tokenSha256', () => {
    it('accepts one hash as a string and keeps it as a one-item list', () => {
      expect(parseRegistry(valid).callers.get('billing')!.tokenSha256).toEqual([BILLING_HASH]);
    });

    it('accepts a list of hashes in the written order', () => {
      const [first, second] = [sha256('egt_old'), sha256('egt_new')];
      const yaml = valid.replace(`"${REPORTS_HASH}"`, `["${first}", "${second}"]`);
      expect(parseRegistry(yaml).callers.get('reports')!.tokenSha256).toEqual([first, second]);
    });

    it('accepts a list of exactly 5', () => {
      const yaml = valid.replace(`"${REPORTS_HASH}"`, `[${manyHashes(5).join(', ')}]`);
      expect(parseRegistry(yaml).callers.get('reports')!.tokenSha256).toHaveLength(5);
    });

    it('accepts a one-item list', () => {
      const yaml = valid.replace(`"${REPORTS_HASH}"`, `["${REPORTS_HASH}"]`);
      expect(parseRegistry(yaml).callers.get('reports')!.tokenSha256).toEqual([REPORTS_HASH]);
    });

    it('lists every hash problem of a caller in one error', () => {
      const yaml = valid.replace(`"${REPORTS_HASH}"`, `[${manyHashes(5).join(', ')}, "bad"]`);
      rejects(yaml, /at most 5 token hashes/, /must be the SHA-256/);
    });
  });

  describe('rateLimit', () => {
    const withDefaults = (block: string) => `defaults:\n  rateLimit: ${block}\n${valid}`;
    const withCallerLimit = (block: string) =>
      valid.replace(
        `tokenSha256: "${REPORTS_HASH}"`,
        `tokenSha256: "${REPORTS_HASH}"\n    rateLimit: ${block}`,
      );

    it('uses 600 per 60 seconds when nothing is set, and leaves callers without an override', () => {
      const registry = parseRegistry(valid);
      expect(registry.defaults.rateLimit).toEqual({ points: 600, durationSeconds: 60 });
      expect(registry.defaults.rateLimit).toEqual(DEFAULT_RATE_LIMIT);
      expect(registry.callers.get('billing')).not.toHaveProperty('rateLimit');
    });

    it('reads defaults and a per-caller override', () => {
      const yaml = withDefaults('{ points: 100, durationSeconds: 10 }').replace(
        `tokenSha256: "${REPORTS_HASH}"`,
        `tokenSha256: "${REPORTS_HASH}"\n    rateLimit: { points: 5, durationSeconds: 1 }`,
      );
      const registry = parseRegistry(yaml);
      expect(registry.defaults.rateLimit).toEqual({ points: 100, durationSeconds: 10 });
      expect(registry.callers.get('reports')!.rateLimit).toEqual({ points: 5, durationSeconds: 1 });
      expect(registry.callers.get('billing')!.rateLimit).toBeUndefined();
    });

    it('accepts the largest allowed values', () => {
      const limit = parseRegistry(withDefaults('{ points: 1000000, durationSeconds: 86400 }'))
        .defaults.rateLimit;
      expect(limit).toEqual({ points: 1_000_000, durationSeconds: 86_400 });
    });

    it.each([
      [
        'an unknown key',
        '{ points: 1, durationSeconds: 1, burst: 2 }',
        /\.burst: .*should not exist/,
      ],
      ['a misspelt key', '{ points: 1, duration: 1 }', /\.duration: .*should not exist/],
      ['a missing durationSeconds', '{ points: 1 }', /durationSeconds: .*integer/],
      ['a missing points', '{ durationSeconds: 1 }', /points: .*integer/],
      ['zero points', '{ points: 0, durationSeconds: 1 }', /points: .*not be less than 1/],
      ['negative points', '{ points: -5, durationSeconds: 1 }', /points: .*not be less than 1/],
      ['fractional points', '{ points: 1.5, durationSeconds: 1 }', /points: .*integer/],
      ['string points', '{ points: "10", durationSeconds: 1 }', /points: .*integer/],
      [
        'huge points',
        '{ points: 1000001, durationSeconds: 1 }',
        /points: .*not be greater than 1000000/,
      ],
      [
        'zero duration',
        '{ points: 1, durationSeconds: 0 }',
        /durationSeconds: .*not be less than 1/,
      ],
      [
        'huge duration',
        '{ points: 1, durationSeconds: 86401 }',
        /durationSeconds: .*not be greater than 86400/,
      ],
      ['a list', '[1]', /: .*object/],
      ['a string', 'fast', /: .*object/],
      ['null', 'null', /: .*object/],
    ])('rejects %s in defaults and in a caller', (_label, block, message) => {
      rejects(withDefaults(block), new RegExp(`defaults\\.rateLimit.*${message.source}`));
      rejects(
        withCallerLimit(block),
        new RegExp(`callers\\.reports\\.rateLimit.*${message.source}`),
      );
    });

    it('rejects an unknown key under defaults', () => {
      rejects(`defaults: { quota: 1 }\n${valid}`, /defaults\.quota: .*should not exist/);
    });

    it('rejects defaults that is not an object', () => {
      rejects(`defaults: 5\n${valid}`, /defaults: .*object/);
    });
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
        'an empty hash list',
        valid.replace(`"${REPORTS_HASH}"`, '[]'),
        /callers\.reports\.tokenSha256: at least one token hash is required/,
      ],
      [
        'more than 5 hashes',
        valid.replace(`"${REPORTS_HASH}"`, `[${manyHashes(6).join(', ')}]`),
        /callers\.reports\.tokenSha256: at most 5 token hashes per caller/,
      ],
      [
        'a bad hash in a list',
        valid.replace(`"${REPORTS_HASH}"`, `["${REPORTS_HASH}", "egt_raw_token"]`),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'an upper-case hash in a list',
        valid.replace(`"${REPORTS_HASH}"`, `["${REPORTS_HASH}", "${sha256('x').toUpperCase()}"]`),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'a number in a hash list',
        valid.replace(`"${REPORTS_HASH}"`, `["${REPORTS_HASH}", 12345]`),
        /callers\.reports\.tokenSha256: must be the SHA-256/,
      ],
      [
        'hashes as a mapping',
        valid.replace(`"${REPORTS_HASH}"`, '{ a: 1 }'),
        /callers\.reports\.tokenSha256: must be the SHA-256 .* or a list of 1 to 5/,
      ],
      [
        'the same hash twice in one list',
        valid.replace(`"${REPORTS_HASH}"`, `["${REPORTS_HASH}", "${REPORTS_HASH}"]`),
        /callers\.reports\.tokenSha256: must not contain duplicates/,
      ],
      [
        'a hash of another caller inside a list',
        valid.replace(`"${REPORTS_HASH}"`, `["${sha256('new')}", "${BILLING_HASH}"]`),
        /callers\.reports\.tokenSha256\[1\]: same token hash as caller "billing"/,
      ],
      [
        'a hash of another caller, listed first',
        valid.replace(`"${BILLING_HASH}"`, `["${sha256('old')}", "${REPORTS_HASH}"]`),
        /callers\.reports\.tokenSha256: same token hash as caller "billing"/,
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
        /providers\.llm\.allowedPaths\[1\]: same path and methods as allowedPaths\[0\]/,
      ],
      [
        'non-string path',
        valid.replace('allowedPaths: ["/**"]', 'allowedPaths: [7]'),
        /providers\.llm\.allowedPaths\[0\]: must be a path string or an object/,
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

  describe('allowedPaths with methods', () => {
    /** Replaces the sms provider's allowedPaths with the given YAML flow sequence. */
    const withPaths = (paths: string) =>
      valid.replace('allowedPaths: ["/messages", "/status/*"]', `allowedPaths: ${paths}`);

    it('keeps a string entry as a string and normalizes an object entry', () => {
      const yaml = withPaths('["/ping", { path: "/messages", methods: [GET, POST] }]');
      expect(parseRegistry(yaml).providers.get('sms')!.allowedPaths).toEqual([
        '/ping',
        { path: '/messages', methods: ['GET', 'POST'] },
      ]);
    });

    it('accepts every supported method', () => {
      const all = '[GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS]';
      const yaml = withPaths(`[{ path: "/x", methods: ${all} }]`);
      expect(parseRegistry(yaml).providers.get('sms')!.allowedPaths).toEqual([
        { path: '/x', methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] },
      ]);
    });

    it('allows the same pattern twice with different method sets', () => {
      const yaml = withPaths(
        '[{ path: "/a", methods: [GET] }, { path: "/a", methods: [POST] }, "/a"]',
      );
      expect(parseRegistry(yaml).providers.get('sms')!.allowedPaths).toHaveLength(3);
    });

    it.each([
      [
        'a lower-case method',
        '[{ path: "/a", methods: [get] }]',
        /providers\.sms\.allowedPaths\[0\]\.methods: invalid method "get"; use uppercase names from GET, HEAD/,
      ],
      [
        'an unknown method',
        '[{ path: "/a", methods: [GET, TRACE] }]',
        /allowedPaths\[0\]\.methods: invalid method "TRACE"/,
      ],
      [
        'a non-string method',
        '[{ path: "/a", methods: [1] }]',
        /allowedPaths\[0\]\.methods: invalid method 1;/,
      ],
      [
        'empty methods',
        '[{ path: "/a", methods: [] }]',
        /allowedPaths\[0\]\.methods: at least one method is required/,
      ],
      [
        'methods that is not a list',
        '[{ path: "/a", methods: GET }]',
        /allowedPaths\[0\]\.methods: is required; write the path as a plain string/,
      ],
      [
        'missing methods',
        '[{ path: "/a" }]',
        /allowedPaths\[0\]\.methods: is required; write the path as a plain string/,
      ],
      [
        'a repeated method',
        '[{ path: "/a", methods: [GET, GET] }]',
        /allowedPaths\[0\]\.methods: must not contain duplicates/,
      ],
      ['a missing path', '[{ methods: [GET] }]', /allowedPaths\[0\]\.path: .*string/],
      [
        'a bad pattern in an object',
        '["/ok", { path: "/a/../b", methods: [GET] }]',
        /providers\.sms\.allowedPaths\[1\]\.path: "\/a\/\.\.\/b": .*"\." or "\.\."/,
      ],
      [
        'an unknown key (a typo must not drop the method limit)',
        '[{ path: "/a", method: [GET] }]',
        /allowedPaths\[0\]\.method: .*should not exist/,
      ],
      [
        'the same path and method set twice, in another order',
        '[{ path: "/a", methods: [GET, POST] }, { path: "/a", methods: [POST, GET] }]',
        /allowedPaths\[1\]: same path and methods as allowedPaths\[0\]/,
      ],
      ['a null entry', '["/ok", null]', /allowedPaths\[1\]: must be a path string or an object/],
      ['an array entry', '[["/a"]]', /allowedPaths\[0\]: must be a path string or an object/],
    ])('rejects %s', (_label, paths, message) => {
      rejects(withPaths(paths), message);
    });
  });

  describe('allowPrivateNetwork and IP-literal upstreams', () => {
    const withUpstream = (upstream: string, optIn = false) =>
      valid.replace(
        'upstream: https://api.sms.example.com/v1/',
        `upstream: ${upstream}${optIn ? '\n    allowPrivateNetwork: true' : ''}`,
      );

    it('parses the opt-in', () => {
      const sms = parseRegistry(withUpstream('http://10.0.0.5:8080', true)).providers.get('sms')!;
      expect(sms.allowPrivateNetwork).toBe(true);
    });

    it.each([
      'http://93.184.216.34',
      'https://[2606:4700:4700::1111]/v1',
      'https://api.sms.example.com',
      // Hostnames are checked at connect time, not here.
      'http://localhost:4010',
    ])('accepts %s without the opt-in', (upstream) => {
      expect(() => parseRegistry(withUpstream(upstream))).not.toThrow();
    });

    it.each([
      ['http://127.0.0.1:4010', '127.0.0.1 is a loopback address'],
      ['http://10.0.0.5', '10.0.0.5 is a private address'],
      ['http://[::1]:4010', '::1 is a loopback address'],
      ['http://[fd12::1]', 'fd12::1 is a unique local address'],
      ['http://100.64.0.1', '100.64.0.1 is a carrier-grade NAT address'],
    ])('refuses %s unless opted in', (upstream, reason) => {
      rejects(
        withUpstream(upstream),
        new RegExp(`providers\\.sms\\.upstream: ${escapeRegExp(reason)}`),
        /set allowPrivateNetwork: true to allow it/,
      );
      expect(() => parseRegistry(withUpstream(upstream, true))).not.toThrow();
    });

    it.each([
      ['http://169.254.169.254/latest', '169.254.169.254 is a link-local address'],
      ['http://169.254.170.2', '169.254.170.2 is a link-local address'],
      // URL normalises the decimal form to 169.254.169.254.
      ['http://2852039166', '169.254.169.254 is a link-local address'],
      ['http://[fd00:ec2::254]', 'fd00:ec2::254 is a cloud metadata address'],
      ['http://[::ffff:169.254.169.254]', 'is a link-local address'],
      ['http://[fe80::1]', 'fe80::1 is a link-local address'],
      ['http://0.0.0.0:4010', '0.0.0.0 is an unspecified address'],
    ])('always refuses %s, even with the opt-in', (upstream, reason) => {
      for (const optIn of [false, true]) {
        rejects(withUpstream(upstream, optIn), new RegExp(reason), /which is always blocked/);
      }
    });

    it.each([
      ['a string', '"yes"'],
      ['a number', '1'],
    ])('rejects allowPrivateNetwork as %s', (_label, value) => {
      rejects(
        valid.replace('timeoutMs: 120000', `allowPrivateNetwork: ${value}`),
        /providers\.llm\.allowPrivateNetwork: .*boolean/,
      );
    });
  });

  describe('circuitBreaker', () => {
    const withBreaker = (block: string) =>
      valid.replace('timeoutMs: 120000', `timeoutMs: 120000\n    circuitBreaker: ${block}`);

    it('merges a partial override with the defaults', () => {
      const llm = parseRegistry(
        withBreaker('{ volumeThreshold: 3, resetTimeoutMs: 5000 }'),
      ).providers.get('llm')!;
      expect(llm.circuitBreaker).toEqual({
        errorThresholdPercentage: 50,
        volumeThreshold: 3,
        rollingCountTimeoutMs: 10_000,
        resetTimeoutMs: 5_000,
      });
    });

    it('accepts a full override', () => {
      const block =
        '{ errorThresholdPercentage: 25, volumeThreshold: 10, rollingCountTimeoutMs: 60000, resetTimeoutMs: 120000 }';
      expect(parseRegistry(withBreaker(block)).providers.get('llm')!.circuitBreaker).toEqual({
        errorThresholdPercentage: 25,
        volumeThreshold: 10,
        rollingCountTimeoutMs: 60_000,
        resetTimeoutMs: 120_000,
      });
    });

    it.each([
      ['an unknown key', '{ retries: 3 }', /circuitBreaker\.retries: .*should not exist/],
      [
        'a misspelt key',
        '{ resetTimeout: 3000 }',
        /circuitBreaker\.resetTimeout: .*should not exist/,
      ],
      ['a list', '[1]', /circuitBreaker: .*object/],
      ['a string', 'on', /circuitBreaker: .*object/],
      [
        'threshold 0',
        '{ errorThresholdPercentage: 0 }',
        /errorThresholdPercentage: .*not be less than 1/,
      ],
      [
        'threshold 100',
        '{ errorThresholdPercentage: 100 }',
        /errorThresholdPercentage: .*not be greater than 99/,
      ],
      [
        'a fractional threshold',
        '{ errorThresholdPercentage: 50.5 }',
        /errorThresholdPercentage: .*integer/,
      ],
      ['volumeThreshold 0', '{ volumeThreshold: 0 }', /volumeThreshold: .*not be less than 1/],
      ['a string volumeThreshold', '{ volumeThreshold: "5" }', /volumeThreshold: .*integer/],
      [
        'a tiny window',
        '{ rollingCountTimeoutMs: 10 }',
        /rollingCountTimeoutMs: .*not be less than 1000/,
      ],
      [
        'a huge window',
        '{ rollingCountTimeoutMs: 600001 }',
        /rollingCountTimeoutMs: .*not be greater than 600000/,
      ],
      ['a tiny reset', '{ resetTimeoutMs: 999 }', /resetTimeoutMs: .*not be less than 1000/],
      ['a negative reset', '{ resetTimeoutMs: -1 }', /resetTimeoutMs: .*not be less than 1000/],
      [
        'a huge reset',
        '{ resetTimeoutMs: 3600001 }',
        /resetTimeoutMs: .*not be greater than 3600000/,
      ],
      ['a null field', '{ volumeThreshold: null }', /volumeThreshold: .*integer/],
    ])('rejects %s', (_label, block, message) => {
      rejects(withBreaker(block), message);
    });
  });

  describe('gateway.callerTokenHeaders', () => {
    const withGateway = (block: string) => `gateway:\n${block}\n${valid}`;
    const withHeaders = (list: string) => withGateway(`  callerTokenHeaders: ${list}`);

    it('defaults to authorization and x-egress-token when absent', () => {
      expect(parseRegistry(valid).gateway.callerTokenHeaders).toEqual([
        'authorization',
        'x-egress-token',
      ]);
      expect(parseRegistry(valid).gateway.callerTokenHeaders).toEqual(DEFAULT_CALLER_TOKEN_HEADERS);
    });

    it('defaults when the gateway block is empty', () => {
      expect(parseRegistry(withGateway('  {}')).gateway.callerTokenHeaders).toEqual(
        DEFAULT_CALLER_TOKEN_HEADERS,
      );
    });

    it('reads a list, in the order given', () => {
      const registry = parseRegistry(withHeaders('[x-api-key, authorization, x-egress-token]'));
      expect(registry.gateway.callerTokenHeaders).toEqual([
        'x-api-key',
        'authorization',
        'x-egress-token',
      ]);
    });

    it('accepts a list of exactly 5', () => {
      const list = '[authorization, x-egress-token, x-api-key, x-token-a, x-token-b]';
      expect(parseRegistry(withHeaders(list)).gateway.callerTokenHeaders).toHaveLength(5);
    });

    it('gives each registry its own list, so the shared defaults stay unchanged', () => {
      (parseRegistry(valid).gateway.callerTokenHeaders as string[]).push('x-other');
      expect(DEFAULT_CALLER_TOKEN_HEADERS).toEqual(['authorization', 'x-egress-token']);
      expect(parseRegistry(valid).gateway.callerTokenHeaders).toEqual(DEFAULT_CALLER_TOKEN_HEADERS);
    });

    it.each([
      ['an empty list', '[]', /gateway\.callerTokenHeaders: .*at least one header/],
      ['null', 'null', /gateway\.callerTokenHeaders: .*list of lower-case header names/],
      ['a string', 'x-api-key', /gateway\.callerTokenHeaders: .*list of lower-case header names/],
      [
        'more than 5 headers',
        '[a-1, a-2, a-3, a-4, a-5, a-6]',
        /gateway\.callerTokenHeaders: .*at most 5 headers/,
      ],
      ['a duplicate', '[x-api-key, x-api-key]', /callerTokenHeaders: .*duplicates/],
      ['an upper-case name', '[X-Api-Key]', /"X-Api-Key" must be lower case/],
      ['a name with a space', '["x api key"]', /"x api key" not a valid HTTP header name/],
      ['an empty name', '[""]', /"" not a valid HTTP header name/],
      ['a name with a colon', '["x-api:key"]', /not a valid HTTP header name/],
      ['a number', '[5]', /each value in callerTokenHeaders must be a string/],
      ['host', '[host]', /"host" cannot carry a caller token/],
      ['connection', '[connection]', /"connection" cannot carry a caller token/],
      ['content-length', '[content-length]', /"content-length" cannot carry a caller token/],
      ['transfer-encoding', '[transfer-encoding]', /"transfer-encoding" cannot carry/],
      ['cookie', '[cookie]', /"cookie" cannot carry a caller token/],
      ['proxy-authorization', '[proxy-authorization]', /"proxy-authorization" cannot carry/],
      ['x-request-id', '[x-request-id]', /"x-request-id" cannot carry a caller token/],
    ])('rejects %s', (_label, list, message) => {
      rejects(withHeaders(list), message);
    });

    it('names every bad entry in the list', () => {
      rejects(withHeaders('[x-ok, Host, cookie]'), /"Host" must be lower case; "cookie" cannot/);
    });

    it('rejects an unknown key under gateway', () => {
      rejects(
        withGateway('  callerTokenHeader: [x-api-key]'),
        /gateway\.callerTokenHeader: .*should not exist/,
      );
    });

    it('rejects a gateway block that is not an object', () => {
      rejects(`gateway: 5\n${valid}`, /gateway: .*object/);
      rejects(`gateway: null\n${valid}`, /gateway: .*object/);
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

  it('loads the shipped example config used by the docker compose demo', () => {
    const { providers } = loadRegistry(join(__dirname, '../../config/providers.example.yaml'));
    const mock = providers.get('mock')!;
    expect(mock.upstream.hostname).toBe('mock-provider');
    // The demo mock sits on a private Docker network address.
    expect(mock.allowPrivateNetwork).toBe(true);
  });

  it('never puts a hash in an error message', () => {
    const yaml = valid.replace(REPORTS_HASH, BILLING_HASH);
    expect(() => parseRegistry(yaml)).toThrow(RegistryError);
    expect(() => parseRegistry(yaml)).not.toThrow(BILLING_HASH);
  });
});

import {
  DEFAULT_CIRCUIT_BREAKER,
  type AllowedPath,
  type ProviderConfig,
} from '../registry/provider-config';
import { AccessPolicyService } from './access-policy.service';

const provider: ProviderConfig = {
  name: 'sms',
  upstream: new URL('https://api.sms.example.com'),
  auth: { type: 'header', name: 'x-api-key', prefix: '', key: { env: 'SMS_KEY' } },
  timeoutMs: 30_000,
  allowedCallers: new Set(['billing']),
  allowedPaths: ['/v1/messages', '/v1/files/**'],
  allowPrivateNetwork: false,
  circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER },
};

const withPaths = (allowedPaths: AllowedPath[]): ProviderConfig => ({ ...provider, allowedPaths });
const billing = { name: 'billing' };

describe('AccessPolicyService', () => {
  const policy = new AccessPolicyService();

  it('allows a listed caller on an allowed path', () => {
    expect(policy.check({ name: 'billing' }, provider, '/v1/messages', 'GET')).toEqual({
      ok: true,
    });
    expect(policy.check({ name: 'billing' }, provider, '/v1/files/a/b', 'DELETE')).toEqual({
      ok: true,
    });
  });

  it('refuses a caller that is not listed, with the caller named', () => {
    expect(policy.check({ name: 'reports' }, provider, '/v1/messages', 'GET')).toEqual({
      ok: false,
      code: 'caller_not_allowed',
      message: 'caller "reports" may not use provider "sms"',
    });
  });

  it('refuses a path that matches no pattern, without echoing it', () => {
    const decision = policy.check({ name: 'billing' }, provider, '/v2/secret-admin', 'GET');
    expect(decision).toEqual({
      ok: false,
      code: 'path_not_allowed',
      message: 'path not allowed for provider "sms"',
    });
  });

  it('checks the caller before the path', () => {
    const decision = policy.check({ name: 'reports' }, provider, '/v2/secret-admin', 'GET');
    expect(decision).toMatchObject({ ok: false, code: 'caller_not_allowed' });
  });

  describe('method rules', () => {
    const github = withPaths([
      { path: '/repos/*/issues', methods: ['GET'] },
      { path: '/repos/*/issues/*/comments', methods: ['POST'] },
      { path: '/repos/*/pulls', methods: ['GET', 'POST'] },
      '/open/**',
    ]);

    it('allows a listed method and refuses another on the same path', () => {
      expect(policy.check(billing, github, '/repos/a/issues', 'GET')).toEqual({ ok: true });
      expect(policy.check(billing, github, '/repos/a/issues/7/comments', 'POST')).toEqual({
        ok: true,
      });
      expect(policy.check(billing, github, '/repos/a/issues', 'POST')).toEqual({
        ok: false,
        code: 'method_not_allowed',
        message: 'method not allowed for this path on provider "sms"',
      });
      expect(policy.check(billing, github, '/repos/a/issues/7/comments', 'GET')).toMatchObject({
        code: 'method_not_allowed',
      });
    });

    it('answers path_not_allowed, not method_not_allowed, when no pattern matches', () => {
      expect(policy.check(billing, github, '/repos/a/secrets', 'POST')).toMatchObject({
        code: 'path_not_allowed',
      });
    });

    it('lets GET rules cover HEAD, but not the other way round', () => {
      expect(policy.check(billing, github, '/repos/a/issues', 'HEAD')).toEqual({ ok: true });
      const headOnly = withPaths([{ path: '/ping', methods: ['HEAD'] }]);
      expect(policy.check(billing, headOnly, '/ping', 'HEAD')).toEqual({ ok: true });
      expect(policy.check(billing, headOnly, '/ping', 'GET')).toMatchObject({
        code: 'method_not_allowed',
      });
    });

    it('does not let POST cover HEAD or GET', () => {
      expect(policy.check(billing, github, '/repos/a/issues/7/comments', 'HEAD')).toMatchObject({
        code: 'method_not_allowed',
      });
    });

    it('allows any method on a plain string entry, including odd ones', () => {
      for (const method of ['GET', 'POST', 'DELETE', 'PROPFIND', 'get']) {
        expect(policy.check(billing, github, '/open/x', method)).toEqual({ ok: true });
      }
    });

    it('compares methods exactly: a lower-case method matches no rule', () => {
      expect(policy.check(billing, github, '/repos/a/issues', 'get')).toMatchObject({
        code: 'method_not_allowed',
      });
    });

    it('unions the rules for one path: any matching entry may allow the method', () => {
      const split = withPaths([
        { path: '/items', methods: ['GET'] },
        { path: '/items', methods: ['POST'] },
      ]);
      expect(policy.check(billing, split, '/items', 'GET')).toEqual({ ok: true });
      expect(policy.check(billing, split, '/items', 'POST')).toEqual({ ok: true });
      expect(policy.check(billing, split, '/items', 'DELETE')).toMatchObject({
        code: 'method_not_allowed',
      });
    });

    it('an overlapping wildcard rule can allow what a narrower rule does not', () => {
      const overlap = withPaths([
        { path: '/items/*', methods: ['GET'] },
        { path: '/items/**', methods: ['DELETE'] },
      ]);
      expect(policy.check(billing, overlap, '/items/1', 'DELETE')).toEqual({ ok: true });
    });

    it('does not echo the path or the method', () => {
      const decision = policy.check(billing, github, '/repos/a/issues', 'POST');
      expect(JSON.stringify(decision)).not.toMatch(/repos|issues|POST/);
    });

    it('checks the caller first', () => {
      expect(policy.check({ name: 'reports' }, github, '/repos/a/issues', 'POST')).toMatchObject({
        code: 'caller_not_allowed',
      });
    });
  });
});

import { DEFAULT_CIRCUIT_BREAKER, type ProviderConfig } from '../registry/provider-config';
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

describe('AccessPolicyService', () => {
  const policy = new AccessPolicyService();

  it('allows a listed caller on an allowed path', () => {
    expect(policy.check({ name: 'billing' }, provider, '/v1/messages')).toEqual({ ok: true });
    expect(policy.check({ name: 'billing' }, provider, '/v1/files/a/b')).toEqual({ ok: true });
  });

  it('refuses a caller that is not listed, with the caller named', () => {
    expect(policy.check({ name: 'reports' }, provider, '/v1/messages')).toEqual({
      ok: false,
      code: 'caller_not_allowed',
      message: 'caller "reports" may not use provider "sms"',
    });
  });

  it('refuses a path that matches no pattern, without echoing it', () => {
    const decision = policy.check({ name: 'billing' }, provider, '/v2/secret-admin');
    expect(decision).toEqual({
      ok: false,
      code: 'path_not_allowed',
      message: 'path not allowed for provider "sms"',
    });
  });

  it('checks the caller before the path', () => {
    const decision = policy.check({ name: 'reports' }, provider, '/v2/secret-admin');
    expect(decision).toMatchObject({ ok: false, code: 'caller_not_allowed' });
  });
});

import fc from 'fast-check';
import {
  DEFAULT_CIRCUIT_BREAKER,
  HTTP_METHODS,
  type ProviderConfig,
} from '../registry/provider-config';
import { AccessPolicyService } from './access-policy.service';

const provider: ProviderConfig = {
  name: 'p',
  upstream: new URL('https://api.example.com'),
  auth: { type: 'header', name: 'x-api-key', prefix: '', key: { env: 'KEY' } },
  timeoutMs: 30_000,
  allowedCallers: new Set(['a']),
  allowedPaths: [
    '/open/**',
    { path: '/repos/*/issues', methods: ['GET'] },
    { path: '/repos/*/issues/*/comments', methods: ['POST', 'PUT'] },
  ],
  allowPrivateNetwork: false,
  circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER },
};

const policy = new AccessPolicyService();
const NUM_RUNS = 1000;

/** Anything a client could send as a method token, plus the known ones. */
const anyMethod = fc.oneof(
  fc.constantFrom(...HTTP_METHODS, 'CONNECT', 'TRACE', 'get', ''),
  fc.string({ maxLength: 12 }),
);
const anyPath = fc.oneof(
  fc.string({ maxLength: 30 }),
  fc.string({ unit: fc.constantFrom(...'ab/./%;*\\?#'), maxLength: 30 }),
  fc.constantFrom('/repos/x/issues', '/repos/x/issues/1/comments', '/open', '/open/a/b', '/'),
);

describe('access policy (property tests)', () => {
  it('never throws, and always answers with a known decision', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant('a'), fc.string({ maxLength: 8 })),
        anyPath,
        anyMethod,
        (name, path, method) => {
          const decision = policy.check({ name }, provider, path, method);
          if (!decision.ok) {
            expect(['caller_not_allowed', 'path_not_allowed', 'method_not_allowed']).toContain(
              decision.code,
            );
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('a path that is not listed never gets method_not_allowed', () => {
    fc.assert(
      fc.property(anyPath, anyMethod, (path, method) => {
        const decision = policy.check({ name: 'a' }, provider, path, method);
        if (!decision.ok && decision.code === 'method_not_allowed') {
          expect(path).toMatch(/^\/repos\/[^/]+\/issues(\/[^/]+\/comments)?$/);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a plain string entry allows every method', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), anyMethod, (rest, method) => {
        expect(policy.check({ name: 'a' }, provider, `/open/${rest}`, method)).toEqual({
          ok: true,
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

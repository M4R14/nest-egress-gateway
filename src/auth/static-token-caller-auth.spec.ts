import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { CallerConfig } from '../registry/provider-config';
import { presentedToken, StaticTokenCallerAuth } from './static-token-caller-auth';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const callers = new Map<string, CallerConfig>([
  ['billing', { name: 'billing', tokenSha256: [sha256('egt_billing')] }],
  ['reports', { name: 'reports', tokenSha256: [sha256('egt_reports')] }],
]);

describe('StaticTokenCallerAuth', () => {
  const auth = new StaticTokenCallerAuth(callers);
  const who = (headers: IncomingHttpHeaders) => auth.authenticate(headers)?.name;

  it('accepts a valid token in Authorization: Bearer', () => {
    expect(who({ authorization: 'Bearer egt_billing' })).toBe('billing');
    expect(who({ authorization: 'Bearer egt_reports' })).toBe('reports');
  });

  it('accepts the Bearer scheme in any case', () => {
    expect(who({ authorization: 'bearer egt_billing' })).toBe('billing');
  });

  it('accepts a valid token in x-egress-token', () => {
    expect(who({ 'x-egress-token': 'egt_billing' })).toBe('billing');
  });

  it('accepts the same token in both headers', () => {
    expect(who({ authorization: 'Bearer egt_billing', 'x-egress-token': 'egt_billing' })).toBe(
      'billing',
    );
  });

  it.each<[string, IncomingHttpHeaders]>([
    ['no headers', {}],
    ['an unknown token', { authorization: 'Bearer egt_nope' }],
    ['an unknown x-egress-token', { 'x-egress-token': 'egt_nope' }],
    ['the hash instead of the token', { authorization: `Bearer ${sha256('egt_billing')}` }],
    ['a token with a different case', { authorization: 'Bearer EGT_BILLING' }],
    ['an empty x-egress-token', { 'x-egress-token': '' }],
    ['a Basic Authorization header', { authorization: 'Basic ZWd0X2JpbGxpbmc=' }],
    ['a bare token in Authorization', { authorization: 'egt_billing' }],
    ['Bearer without a token', { authorization: 'Bearer ' }],
    ['Bearer with two words', { authorization: 'Bearer egt_billing extra' }],
    [
      'two different valid tokens',
      { authorization: 'Bearer egt_billing', 'x-egress-token': 'egt_reports' },
    ],
    [
      'a valid and an invalid token',
      { authorization: 'Bearer egt_billing', 'x-egress-token': 'egt_nope' },
    ],
  ])('refuses %s', (_label, headers) => {
    expect(auth.authenticate(headers)).toBeUndefined();
  });

  it('uses x-egress-token when Authorization holds another scheme', () => {
    expect(who({ authorization: 'Basic abc', 'x-egress-token': 'egt_reports' })).toBe('reports');
  });

  it('returns a caller with no secret material on it', () => {
    expect(auth.authenticate({ authorization: 'Bearer egt_billing' })).toEqual({
      name: 'billing',
    });
  });
});

describe('StaticTokenCallerAuth with several hashes per caller', () => {
  const rotating = new StaticTokenCallerAuth(
    new Map<string, CallerConfig>([
      [
        'billing',
        { name: 'billing', tokenSha256: [sha256('egt_billing_old'), sha256('egt_billing_new')] },
      ],
      ['reports', { name: 'reports', tokenSha256: [sha256('egt_reports')] }],
    ]),
  );
  const who = (token: string) => rotating.authenticate({ authorization: `Bearer ${token}` })?.name;

  it('accepts every token of a caller as that caller', () => {
    expect(who('egt_billing_old')).toBe('billing');
    expect(who('egt_billing_new')).toBe('billing');
    expect(who('egt_reports')).toBe('reports');
  });

  it('still refuses an unknown token', () => {
    expect(who('egt_billing_older')).toBeUndefined();
  });

  it('compares every stored hash, with no early exit', () => {
    // Without an early exit, a hit on the first hash costs as many comparisons as a miss.
    const crypto = jest.requireActual<typeof import('node:crypto')>('node:crypto');
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    try {
      who('egt_billing_old');
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('presentedToken', () => {
  it.each<[IncomingHttpHeaders, string | undefined]>([
    [{ authorization: 'Bearer t1' }, 't1'],
    [{ authorization: 'Bearer   t1' }, 't1'],
    [{ 'x-egress-token': 't1' }, 't1'],
    [{ authorization: 'Bearer t1', 'x-egress-token': 't1' }, 't1'],
    [{ authorization: 'Bearer t1', 'x-egress-token': 't2' }, undefined],
    [{ authorization: 'Token t1' }, undefined],
    [{ authorization: 'Token t1', 'x-egress-token': 't2' }, 't2'],
    [{}, undefined],
  ])('%j -> %p', (headers, token) => {
    expect(presentedToken(headers)).toBe(token);
  });
});

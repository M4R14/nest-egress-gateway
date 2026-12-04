import { splitPath } from './split-path';

describe('splitPath', () => {
  it.each([
    ['/sms/v1/messages', 'sms', '/v1/messages'],
    ['/sms/v1/messages?to=1&x=2', 'sms', '/v1/messages?to=1&x=2'],
    ['/sms', 'sms', '/'],
    ['/sms/', 'sms', '/'],
    ['/sms?x=1', 'sms', '/?x=1'],
    ['/sms/a%20b', 'sms', '/a%20b'],
  ])('%s -> %s + %s', (url, provider, rest) => {
    expect(splitPath(url)).toEqual({ ok: true, provider, rest });
  });

  it.each(['/', '', '?x=1', '//v1'])('no provider in %p', (url) => {
    expect(splitPath(url)).toEqual({ ok: false, reason: 'no_provider' });
  });

  it.each([
    '/sms/../admin',
    '/sms/./v1',
    '/../sms/v1',
    '/sms/%2e%2e/admin',
    '/sms/%2E%2e/admin',
    '/sms/.%2e/admin',
    '/sms/a%2fb',
    '/sms/a%5Cb',
    '/sms/a\\..\\b',
  ])('refuses %s', (url) => {
    expect(splitPath(url)).toEqual({ ok: false, reason: 'dot_segment' });
  });
});

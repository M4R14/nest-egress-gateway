import { matchesAnyPath, matchPath, pathPatternProblem } from './path-pattern';

describe('matchPath', () => {
  it.each([
    // exact
    ['/v1/messages', '/v1/messages'],
    // "*" is one non-empty segment
    ['/v1/status/*', '/v1/status/42'],
    ['/v1/*/items', '/v1/abc/items'],
    ['/*', '/v1'],
    // trailing "**" is zero or more segments
    ['/v1/files/**', '/v1/files'],
    ['/v1/files/**', '/v1/files/'],
    ['/v1/files/**', '/v1/files/a'],
    ['/v1/files/**', '/v1/files/a/b/c'],
    ['/v1/*/**', '/v1/x'],
    // "/**" is everything, including the root
    ['/**', '/'],
    ['/**', '/v1'],
    ['/**', '/v1/a//b/'],
    // "*" takes an encoded segment as it is
    ['/v1/status/*', '/v1/status/a%20b'],
  ])('%s matches %s', (pattern, path) => {
    expect(pathPatternProblem(pattern)).toBeUndefined();
    expect(matchPath(pattern, path)).toBe(true);
  });

  it.each([
    // literal and case
    ['/v1/messages', '/v1/message'],
    ['/v1/messages', '/v1/messagesX'],
    ['/v1/messages', '/V1/messages'],
    ['/v1/messages', '/v1/Messages'],
    // segment count
    ['/v1/messages', '/v1'],
    ['/v1/messages', '/v1/messages/x'],
    ['/v1/messages', '/v1/messages/'],
    ['/v1/messages', '/'],
    // "*" needs exactly one non-empty segment
    ['/v1/status/*', '/v1/status'],
    ['/v1/status/*', '/v1/status/'],
    ['/v1/status/*', '/v1/status/42/x'],
    ['/v1/*/items', '/v1//items'],
    ['/*', '/'],
    // "**" does not stretch the literal before it
    ['/v1/files/**', '/v1/filesX'],
    ['/v1/files/**', '/v1'],
    ['/v1/*/**', '/v1'],
    // encoded spelling of a literal is not the literal
    ['/v1/messages', '/v1/%6Dessages'],
    // not a path
    ['/**', ''],
    ['/**', 'v1'],
  ])('%s does not match %p', (pattern, path) => {
    expect(pathPatternProblem(pattern)).toBeUndefined();
    expect(matchPath(pattern, path)).toBe(false);
  });

  it('matchesAnyPath needs one matching pattern', () => {
    const patterns = ['/v1/messages', '/v1/status/*'];
    expect(matchesAnyPath(patterns, '/v1/status/1')).toBe(true);
    expect(matchesAnyPath(patterns, '/v1/other')).toBe(false);
    expect(matchesAnyPath([], '/v1/messages')).toBe(false);
  });
});

describe('pathPatternProblem', () => {
  it.each(['/v1/messages', '/*', '/**', '/v1/*/x/**', "/a-b_c.d~e!$&'()+,;=:@"])(
    'accepts %s',
    (pattern) => {
      expect(pathPatternProblem(pattern)).toBeUndefined();
    },
  );

  it.each([
    ['', /start with "\/"/],
    ['v1/messages', /start with "\/"/],
    ['*', /start with "\/"/],
    ['/', /use "\/\*\*"/],
    ['/v1/', /empty segments/],
    ['/v1//x', /empty segments/],
    ['//', /empty segments/],
    ['/**/x', /last segment/],
    ['/v1/**/**', /last segment/],
    ['/v1/a*', /whole segments/],
    ['/v1/***', /whole segments/],
    ['/v1/../admin', /"\." or "\.\."/],
    ['/v1/./x', /"\." or "\.\."/],
    ['/v1/x?y=1', /may only use/],
    ['/v1/x#y', /may only use/],
    ['/v1/%2e%2e', /may only use/],
    ['/v1\\x', /may only use/],
    ['/v1/a b', /may only use/],
    ['/v1/\u00e9', /may only use/],
  ])('rejects %p', (pattern, message) => {
    expect(pathPatternProblem(pattern)).toMatch(message);
  });
});

export type SplitPath =
  /** `rest` keeps the query; `path` is the same without it, for allowlist checks. */
  | { ok: true; provider: string; rest: string; path: string }
  | { ok: false; reason: 'no_provider' | 'dot_segment' };

/**
 * Splits "/sms/v1/messages?x=1" into provider "sms", rest "/v1/messages?x=1"
 * and path "/v1/messages".
 *
 * Refused, because an upstream might normalise them and step outside the
 * base path in the config: dot segments ("..", ".", "%2e%2e", and "..;x"
 * since ";" starts a path parameter), encoded slashes ("%2f", "%5c") and
 * backslashes.
 */
export function splitPath(originalUrl: string): SplitPath {
  const queryStart = originalUrl.indexOf('?');
  const path = queryStart === -1 ? originalUrl : originalUrl.slice(0, queryStart);
  const query = queryStart === -1 ? '' : originalUrl.slice(queryStart);

  const segments = path.split('/');
  if (segments.some(isUnsafeSegment)) return { ok: false, reason: 'dot_segment' };

  const provider = segments[1] ?? '';
  if (provider === '') return { ok: false, reason: 'no_provider' };

  const restPath = '/' + segments.slice(2).join('/');
  return { ok: true, provider, rest: restPath + query, path: restPath };
}

function isUnsafeSegment(segment: string): boolean {
  if (segment.includes('\\') || /%(2f|5c)/i.test(segment)) return true;
  // Java/Tomcat treat ";..." as path parameters, so "..;x" acts as "..".
  const beforeParams = segment.split(/;|%3b/i)[0];
  const decoded = beforeParams.replace(/%2e/gi, '.');
  return decoded === '.' || decoded === '..';
}

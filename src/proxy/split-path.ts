export type SplitPath =
  | { ok: true; provider: string; rest: string }
  | { ok: false; reason: 'no_provider' | 'dot_segment' };

/**
 * Splits "/sms/v1/messages?x=1" into provider "sms" and rest "/v1/messages?x=1".
 *
 * Refused, because an upstream might normalise them and step outside the
 * base path in the config: dot segments ("..", ".", "%2e%2e"), encoded
 * slashes ("%2f", "%5c") and backslashes.
 */
export function splitPath(originalUrl: string): SplitPath {
  const queryStart = originalUrl.indexOf('?');
  const path = queryStart === -1 ? originalUrl : originalUrl.slice(0, queryStart);
  const query = queryStart === -1 ? '' : originalUrl.slice(queryStart);

  const segments = path.split('/');
  if (segments.some(isUnsafeSegment)) return { ok: false, reason: 'dot_segment' };

  const provider = segments[1] ?? '';
  if (provider === '') return { ok: false, reason: 'no_provider' };

  return { ok: true, provider, rest: '/' + segments.slice(2).join('/') + query };
}

function isUnsafeSegment(segment: string): boolean {
  if (segment.includes('\\') || /%(2f|5c)/i.test(segment)) return true;
  const decoded = segment.replace(/%2e/gi, '.');
  return decoded === '.' || decoded === '..';
}

/**
 * Grammar for `allowedPaths` patterns. It is kept small on purpose:
 *
 *   - A pattern starts with "/" and is split into segments on "/".
 *   - No empty segments: no "//" and no trailing "/" (so "/" alone is not a pattern).
 *   - "*" matches exactly one non-empty segment.
 *   - "**" matches zero or more segments, whatever they hold; only allowed as
 *     the last segment. "/**" therefore matches every path, including "/".
 *   - Any other segment matches literally and case-sensitively. It may only use
 *     letters, digits and -._~!$&'()+,;=:@ (RFC 3986 path characters without
 *     "%" and "*"), and may not be "." or "..". So "?", "#", "%", "\" and
 *     spaces are rejected, and "*" must be a whole segment.
 *
 * Paths are matched as received (still percent-encoded and without the
 * query), so an encoded spelling of a literal segment does not match it:
 * encoding can only turn an allow into a deny, never the other way round.
 */
const LITERAL_SEGMENT = /^[A-Za-z0-9._~!$&'()+,;=:@-]+$/;

/** Returns why a pattern is invalid, or undefined when it is valid. */
export function pathPatternProblem(pattern: string): string | undefined {
  if (!pattern.startsWith('/')) return 'must start with "/"';
  if (pattern === '/') return '"/" alone is not a pattern; use "/**" to allow every path';
  const segments = pattern.slice(1).split('/');
  for (const [index, segment] of segments.entries()) {
    if (segment === '') return 'must not contain empty segments ("//" or a trailing "/")';
    if (segment === '**') {
      if (index !== segments.length - 1) return '"**" is only allowed as the last segment';
      continue;
    }
    if (segment === '*') continue;
    if (segment.includes('*')) return '"*" and "**" must be whole segments';
    if (segment === '.' || segment === '..') return 'must not contain "." or ".." segments';
    if (!LITERAL_SEGMENT.test(segment)) {
      return `segment "${segment}" may only use letters, digits and -._~!$&'()+,;=:@`;
    }
  }
  return undefined;
}

/**
 * True when `path` (no query string, starts with "/") matches `pattern`.
 * `pattern` must already have passed pathPatternProblem.
 */
export function matchPath(pattern: string, path: string): boolean {
  if (!path.startsWith('/')) return false;
  const want = pattern.slice(1).split('/');
  // "/" has no segments; "/a/" has segments "a" and "".
  const got = path === '/' ? [] : path.slice(1).split('/');
  for (let i = 0; i < want.length; i++) {
    // Only ever the last pattern segment, so it takes whatever is left, even nothing.
    if (want[i] === '**') return true;
    if (i >= got.length) return false;
    const matches = want[i] === '*' ? got[i] !== '' : want[i] === got[i];
    if (!matches) return false;
  }
  return want.length === got.length;
}

export function matchesAnyPath(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => matchPath(pattern, path));
}

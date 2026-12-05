import fc from 'fast-check';
import { matchPath, pathPatternProblem } from './path-pattern';

const NUM_RUNS = 1000;

/** A literal segment as the grammar allows it: not "", ".", ".." or anything with a "*". */
const literal = fc
  .stringMatching(/^[A-Za-z0-9._~!$&'()+,;=:@-]{1,8}$/)
  .filter((s) => s !== '.' && s !== '..');

const wildcardOrLiteral = fc.oneof(
  { weight: 3, arbitrary: literal },
  { weight: 1, arbitrary: fc.constant('*') },
);

/** Valid patterns: literals and "*", and sometimes a final "**". */
const validPattern = fc
  .tuple(fc.array(wildcardOrLiteral, { minLength: 0, maxLength: 5 }), fc.boolean())
  .map(([segments, tail]) => (tail ? [...segments, '**'] : segments))
  .filter((segments) => segments.length > 0)
  .map((segments) => '/' + segments.join('/'));

/** Anything a request could send as a path, including odd characters and empty segments. */
const anyPath = fc.oneof(
  fc.string({ maxLength: 30 }),
  fc.string({ unit: fc.constantFrom(...'ab/./%;*\\?#'), maxLength: 30 }),
);

/** Number of segments the matcher sees: "/" has none, "/a/" has "a" and "". */
const segmentCount = (path: string) => (path === '/' ? 0 : path.slice(1).split('/').length);

const swapCase = (s: string) =>
  [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('');

describe('path patterns (property tests)', () => {
  it('accepts every generated valid pattern', () => {
    fc.assert(
      fc.property(validPattern, (pattern) => {
        expect(pathPatternProblem(pattern)).toBeUndefined();
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('matchPath never throws for any path', () => {
    fc.assert(
      fc.property(validPattern, anyPath, (pattern, path) => {
        matchPath(pattern, path);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('pathPatternProblem never throws for any string', () => {
    fc.assert(
      fc.property(fc.oneof(anyPath, fc.string({ unit: 'binary', maxLength: 30 })), (pattern) => {
        pathPatternProblem(pattern);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('"/**" matches every path that starts with "/", and none that does not', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (rest) => {
        expect(matchPath('/**', '/' + rest)).toBe(true);
        if (!rest.startsWith('/')) expect(matchPath('/**', rest)).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a literal-only pattern matches exactly that path and nothing else', () => {
    // Near misses (one segment changed, a slash added or removed) are what a
    // random string would almost never produce.
    const nearMiss = (segments: string[], other: string, index: number, kind: number) => {
      const copy = [...segments];
      switch (kind) {
        case 0:
          copy[index % copy.length] = other;
          return '/' + copy.join('/');
        case 1:
          return '/' + copy.join('/') + '/';
        case 2:
          return '/' + copy.slice(0, -1).join('/');
        case 3:
          return '/' + [...copy, other].join('/');
        default:
          return other;
      }
    };
    fc.assert(
      fc.property(
        fc.array(literal, { minLength: 1, maxLength: 5 }),
        fc.oneof(literal, anyPath),
        fc.nat(10),
        fc.nat(4),
        (segments, other, index, kind) => {
          const pattern = '/' + segments.join('/');
          expect(pathPatternProblem(pattern)).toBeUndefined();
          expect(matchPath(pattern, pattern)).toBe(true);

          const path = nearMiss(segments, other, index, kind);
          expect(matchPath(pattern, path)).toBe(path === pattern);
          // A different number of segments can never match.
          if (segmentCount(path) !== segments.length) expect(matchPath(pattern, path)).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('matching is never case-insensitive', () => {
    fc.assert(
      fc.property(fc.array(literal, { minLength: 1, maxLength: 5 }), (segments) => {
        const pattern = '/' + segments.join('/');
        for (const path of [swapCase(pattern), pattern.toUpperCase(), pattern.toLowerCase()]) {
          expect(matchPath(pattern, path)).toBe(path === pattern);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('"*" takes exactly one non-empty segment of any text', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom(...'ab.%;\\?#*2e'), maxLength: 10 }),
        (segment) => {
          expect(matchPath('/v1/*', `/v1/${segment}`)).toBe(segment !== '');
          expect(matchPath('/v1/*', `/v1/${segment}/x`)).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

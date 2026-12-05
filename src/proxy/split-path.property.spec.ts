import fc from 'fast-check';
import { splitPath } from './split-path';

// Pieces that matter to the parser: separators, dots, encodings, params, query.
const PIECES = [
  'a',
  'b',
  'Z',
  '0',
  '9',
  '-',
  '_',
  '/',
  '/',
  '.',
  '..',
  '%',
  '%2e',
  '%2E',
  '%2f',
  '%2F',
  '%5c',
  '%5C',
  '%3b',
  '%3B',
  '%20',
  ';',
  '\\',
  '?',
  '#',
];

/** Mostly structured paths, plus raw character soup. */
const pathish = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.array(fc.constantFrom(...PIECES), { maxLength: 24 }).map((p) => p.join('')),
  },
  {
    weight: 3,
    arbitrary: fc.array(fc.constantFrom(...PIECES), { maxLength: 24 }).map((p) => '/' + p.join('')),
  },
  {
    weight: 1,
    arbitrary: fc.string({ unit: fc.constantFrom(...'ab09/.%;\\?#eEfFcC25'), maxLength: 30 }),
  },
);

/**
 * The rule the parser must enforce, written independently of its regexes:
 * cut a segment at ";" or "%3b", decode "%2e", and it must not be "." or "..".
 */
function decodesToDot(segment: string): boolean {
  let cut = segment.length;
  for (const mark of [';', '%3b', '%3B']) {
    const at = segment.indexOf(mark);
    if (at !== -1) cut = Math.min(cut, at);
  }
  const head = segment.slice(0, cut).replace(/%2[eE]/g, '.');
  return head === '.' || head === '..';
}

const NUM_RUNS = 2000;

describe('splitPath (property tests)', () => {
  it('never throws, whatever the input', () => {
    fc.assert(
      fc.property(fc.oneof(pathish, fc.string({ unit: 'binary', maxLength: 40 })), (url) => {
        splitPath(url);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('when ok, the path part never holds a dot segment, a backslash or an encoded slash', () => {
    fc.assert(
      fc.property(pathish, (url) => {
        const result = splitPath(url);
        if (!result.ok) return;
        // `rest` also carries the query, where these are legitimate; only its path part counts.
        const restPath = result.rest.split('?')[0];
        for (const path of [result.path, restPath]) {
          expect(path).not.toMatch(/\\|%2f|%5c/i);
          for (const segment of path.split('/')) expect(decodesToDot(segment)).toBe(false);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('when ok, path has no "?", rest starts with path, and the provider is a plain segment', () => {
    fc.assert(
      fc.property(pathish, (url) => {
        const result = splitPath(url);
        if (!result.ok) return;
        expect(result.path).not.toContain('?');
        expect(result.rest.startsWith(result.path)).toBe(true);
        expect(result.path.startsWith('/')).toBe(true);
        expect(result.provider).not.toBe('');
        expect(result.provider).not.toMatch(/[/?\\]/);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('refuses every url that has an unsafe segment before the query', () => {
    fc.assert(
      fc.property(pathish, (url) => {
        const before = url.split('?')[0];
        const unsafe = before
          .split('/')
          .some((s) => decodesToDot(s) || s.includes('\\') || /%(2f|5c)/i.test(s));
        if (unsafe) expect(splitPath(url)).toEqual({ ok: false, reason: 'dot_segment' });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('keeps the query byte for byte', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom(...'ab/.%;\\?#2ef'), maxLength: 20 }),
        (query) => {
          const result = splitPath(`/sms/v1/x?${query}`);
          expect(result).toEqual({
            ok: true,
            provider: 'sms',
            rest: `/v1/x?${query}`,
            path: '/v1/x',
          });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

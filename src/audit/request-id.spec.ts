import { requestIdFrom } from './request-id';

describe('requestIdFrom', () => {
  const generate = () => 'generated';

  it.each([
    'abc',
    'req-1',
    'A.b_c-9',
    '0',
    'x'.repeat(128),
    '550e8400-e29b-41d4-a716-446655440000',
  ])('keeps %p', (id) => {
    expect(requestIdFrom(id, generate)).toBe(id);
  });

  it.each<[string, string | string[] | undefined]>([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'x'.repeat(129)],
    ['a space', 'a b'],
    ['a comma (repeated header)', 'a, b'],
    ['a line break', 'a\nb'],
    ['a quote', 'a"b'],
    ['a slash', 'a/b'],
    ['a colon', 'a:b'],
    ['non-ASCII', String.fromCharCode(0xe9)],
    ['an array', ['a', 'b']],
  ])('replaces %s', (_label, header) => {
    expect(requestIdFrom(header, generate)).toBe('generated');
  });

  it('generates UUIDs by default', () => {
    expect(requestIdFrom(undefined)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

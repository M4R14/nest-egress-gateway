import { EnvKeyProvider } from './env-key-provider';
import { KeyUnavailableError } from './key-provider';

describe('EnvKeyProvider', () => {
  const keys = new EnvKeyProvider({
    GOOD: 'secret-value',
    EMPTY: '  ',
    NEWLINE: 'abc\r\nX-Injected: 1',
    PADDED: ' abc ',
  });

  it('returns a set key', async () => {
    await expect(keys.getKey({ env: 'GOOD' })).resolves.toBe('secret-value');
  });

  it.each(['MISSING', 'EMPTY', 'NEWLINE', 'PADDED'])('refuses %s', async (name) => {
    await expect(keys.getKey({ env: name })).rejects.toThrow(KeyUnavailableError);
  });

  it('verify lists every problem by name and never shows values', async () => {
    const error = await keys
      .verify([{ env: 'GOOD' }, { env: 'MISSING' }, { env: 'NEWLINE' }])
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(KeyUnavailableError);
    expect((error as Error).message).toContain('MISSING');
    expect((error as Error).message).toContain('NEWLINE');
    expect((error as Error).message).not.toContain('secret-value');
    expect((error as Error).message).not.toContain('X-Injected');
  });

  it('verify passes when all keys are set', async () => {
    await expect(keys.verify([{ env: 'GOOD' }])).resolves.toBeUndefined();
  });
});

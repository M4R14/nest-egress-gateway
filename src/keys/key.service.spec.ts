import { DEFAULT_CIRCUIT_BREAKER, type ProviderConfig } from '../registry/provider-config';
import type { RegistryService } from '../registry/registry.service';
import { type KeyProvider, KeyUnavailableError } from './key-provider';
import { KeyService } from './key.service';

const provider = (name: string, env: string): ProviderConfig => ({
  name,
  upstream: new URL('https://api.example.com'),
  auth: { type: 'header', name: 'x-api-key', prefix: '', key: { env } },
  timeoutMs: 30_000,
  allowedCallers: new Set(['billing']),
  allowedPaths: ['/**'],
  allowPrivateNetwork: false,
  circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER },
});

const sms = provider('sms', 'SMS_KEY');
const llm = provider('llm', 'LLM_KEY');
const registry = { providers: [sms, llm] } as unknown as RegistryService;

function stub(overrides: Partial<KeyProvider> = {}) {
  return {
    verify: jest.fn(() => Promise.resolve()),
    getKey: jest.fn(() => Promise.resolve('the-key')),
    ...overrides,
  } satisfies KeyProvider;
}

describe('KeyService', () => {
  it('verifies the key refs of every provider', async () => {
    const keyProvider = stub();
    await new KeyService(keyProvider, registry).verify();
    expect(keyProvider.verify).toHaveBeenCalledWith([{ env: 'SMS_KEY' }, { env: 'LLM_KEY' }]);
  });

  it('verifies at module init, so startup fails on a missing key', async () => {
    const keyProvider = stub({
      verify: () => Promise.reject(new KeyUnavailableError('env SMS_KEY is not set')),
    });
    await expect(new KeyService(keyProvider, registry).onModuleInit()).rejects.toThrow(
      /env SMS_KEY is not set/,
    );
  });

  it('gets the key of the given provider through the KeyProvider', async () => {
    const keyProvider = stub();
    await expect(new KeyService(keyProvider, registry).getKey(llm)).resolves.toBe('the-key');
    expect(keyProvider.getKey).toHaveBeenCalledWith({ env: 'LLM_KEY' });
  });

  it('passes a KeyProvider failure on to the caller', async () => {
    const keyProvider = stub({
      getKey: () => Promise.reject(new KeyUnavailableError('env SMS_KEY is not set')),
    });
    await expect(new KeyService(keyProvider, registry).getKey(sms)).rejects.toBeInstanceOf(
      KeyUnavailableError,
    );
  });
});

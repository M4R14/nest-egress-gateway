import type { KeyRef } from '../registry/provider-config';

export const KEY_PROVIDER = Symbol('KEY_PROVIDER');

/**
 * Where provider keys come from. The gateway only talks to this interface,
 * so a secrets manager can replace env vars without touching the proxy.
 */
export interface KeyProvider {
  /** Called once at startup. Throws if any key the registry needs is missing. */
  verify(refs: readonly KeyRef[]): Promise<void>;
  /** Returns the key for one request. Never log the result. */
  getKey(ref: KeyRef): Promise<string>;
}

export class KeyUnavailableError extends Error {
  override name = 'KeyUnavailableError';
}

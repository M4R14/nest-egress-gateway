/** Where a provider's key comes from. Only env in v0.1; other stores come later. */
export interface KeyRef {
  env: string;
}

export interface HeaderAuth {
  type: 'header';
  name: string;
  /** Text put before the key, for example "Bearer ". */
  prefix: string;
  key: KeyRef;
}

export interface ProviderConfig {
  name: string;
  upstream: URL;
  auth: HeaderAuth;
  /** Idle timeout on the upstream socket, so long streams keep working. */
  timeoutMs: number;
}

export type Registry = ReadonlyMap<string, ProviderConfig>;

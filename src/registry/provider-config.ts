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
  /** Names of the callers that may use this provider. */
  allowedCallers: ReadonlySet<string>;
  /** Path patterns (see path-pattern.ts) a request must match. Deny by default. */
  allowedPaths: readonly string[];
}

/** A calling service. Only the hash of its token is stored, never the token. */
export interface CallerConfig {
  name: string;
  /** SHA-256 of the token, 64 lowercase hex chars. */
  tokenSha256: string;
}

export interface Registry {
  callers: ReadonlyMap<string, CallerConfig>;
  providers: ReadonlyMap<string, ProviderConfig>;
}

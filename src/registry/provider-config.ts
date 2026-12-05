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

export interface CircuitBreakerSettings {
  /** Opens when the failure rate in the window is above this percentage. */
  errorThresholdPercentage: number;
  /** Calls needed in the window before the breaker may open at all. */
  volumeThreshold: number;
  /** Length of the rolling statistics window. */
  rollingCountTimeoutMs: number;
  /** How long the breaker stays open before letting one trial call through. */
  resetTimeoutMs: number;
}

export const DEFAULT_CIRCUIT_BREAKER: Readonly<CircuitBreakerSettings> = {
  errorThresholdPercentage: 50,
  volumeThreshold: 5,
  rollingCountTimeoutMs: 10_000,
  resetTimeoutMs: 30_000,
};

/** How many requests a caller may make in a fixed window. */
export interface RateLimitSettings {
  points: number;
  durationSeconds: number;
}

/** Used when neither the caller nor `defaults` sets a limit. */
export const DEFAULT_RATE_LIMIT: Readonly<RateLimitSettings> = {
  points: 600,
  durationSeconds: 60,
};

/** Methods an `allowedPaths` rule may list. Matching is exact; GET also covers HEAD (see policy). */
export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** A path pattern limited to some methods. */
export interface PathRule {
  path: string;
  methods: readonly HttpMethod[];
}

/** A plain pattern string allows every method; a PathRule only the listed ones. */
export type AllowedPath = string | PathRule;

export interface ProviderConfig {
  name: string;
  upstream: URL;
  auth: HeaderAuth;
  /** Idle timeout on the upstream socket, so long streams keep working. */
  timeoutMs: number;
  /** Names of the callers that may use this provider. */
  allowedCallers: ReadonlySet<string>;
  /** Path patterns (see path-pattern.ts), each optionally limited to methods. Deny by default. */
  allowedPaths: readonly AllowedPath[];
  /**
   * Also allow private, unique local, loopback and carrier-grade NAT
   * upstream addresses (see ip-policy.ts). Link-local and metadata
   * addresses stay blocked either way.
   */
  allowPrivateNetwork: boolean;
  circuitBreaker: CircuitBreakerSettings;
}

/** A calling service. Only the hashes of its tokens are stored, never a token. */
export interface CallerConfig {
  name: string;
  /**
   * SHA-256 of each active token, 64 lowercase hex chars. One entry normally;
   * two while the caller's token is being rotated.
   */
  tokenSha256: readonly string[];
  /** Set only when the caller overrides `defaults.rateLimit`. */
  rateLimit?: RateLimitSettings;
}

export interface Registry {
  /** Always filled in: the file's `defaults`, or the built-in values. */
  defaults: { rateLimit: RateLimitSettings };
  callers: ReadonlyMap<string, CallerConfig>;
  providers: ReadonlyMap<string, ProviderConfig>;
}

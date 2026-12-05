export const SHUTDOWN_OPTIONS = Symbol('SHUTDOWN_OPTIONS');

export interface ShutdownOptions {
  /**
   * Time after the signal during which requests are still served while
   * /healthz already says "draining", so a load balancer can deregister
   * this instance first.
   */
  delayMs: number;
  /** How long to wait for in-flight requests before they are cut. */
  graceMs: number;
}

/** Below Kubernetes' default termination grace period of 30 s. */
export const DEFAULT_SHUTDOWN_OPTIONS: Readonly<ShutdownOptions> = {
  delayMs: 0,
  graceMs: 25_000,
};

export const MAX_SHUTDOWN_MS = 600_000;

function checked(name: string, value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_SHUTDOWN_MS) {
    throw new Error(`${name} must be a whole number of milliseconds from 0 to ${MAX_SHUTDOWN_MS}`);
  }
  return value as number;
}

/** A bad value stops the gateway at startup, like a bad registry, not at the first SIGTERM. */
export function shutdownOptionsFrom(
  env: NodeJS.ProcessEnv,
  overrides: Partial<ShutdownOptions> = {},
): ShutdownOptions {
  const fromEnv = (name: string, fallback: number): number => {
    const text = env[name];
    if (text === undefined || text.trim() === '') return fallback;
    // Number('') is 0 and Number('1e3') is 1000: only plain digits are accepted.
    return checked(name, /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN);
  };
  return {
    delayMs:
      overrides.delayMs !== undefined
        ? checked('shutdown.delayMs', overrides.delayMs)
        : fromEnv('EGRESS_SHUTDOWN_DELAY_MS', DEFAULT_SHUTDOWN_OPTIONS.delayMs),
    graceMs:
      overrides.graceMs !== undefined
        ? checked('shutdown.graceMs', overrides.graceMs)
        : fromEnv('EGRESS_SHUTDOWN_GRACE_MS', DEFAULT_SHUTDOWN_OPTIONS.graceMs),
  };
}

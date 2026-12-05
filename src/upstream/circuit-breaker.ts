import CircuitBreaker from 'opossum';
import type { CircuitBreakerSettings } from '../registry/provider-config';

/** The provider answered with a 5xx. The response itself still goes to the client. */
export class UpstreamServerError extends Error {
  override name = 'UpstreamServerError';
  constructor(readonly status: number) {
    super(`upstream answered ${status}`);
  }
}

/** The client went away before the provider answered: says nothing about the provider. */
export class ClientAbortedError extends Error {
  override name = 'ClientAbortedError';
}

/** A forwarded call: starts the proxying and settles when the upstream outcome is known. */
export type ForwardedCall = () => Promise<void>;
export type ProviderBreaker = CircuitBreaker<[ForwardedCall], void>;

/**
 * One breaker per provider. It only observes: the action runs the forwarded
 * call, whose promise settles on the upstream outcome (see UpstreamOutcome),
 * while the response streams to the client on its own. No retries.
 */
export function createCircuitBreaker(settings: CircuitBreakerSettings): ProviderBreaker {
  return new CircuitBreaker((call: ForwardedCall) => call(), {
    // The gateway's idle timeout already ends hung calls, and a timeout here
    // would fire on long but healthy streams.
    timeout: false,
    errorThresholdPercentage: settings.errorThresholdPercentage,
    volumeThreshold: settings.volumeThreshold,
    rollingCountTimeout: settings.rollingCountTimeoutMs,
    resetTimeout: settings.resetTimeoutMs,
    // opossum counts a filtered error as a success; a client abort is the
    // closest thing to neutral it offers.
    errorFilter: (err) => err instanceof ClientAbortedError,
  });
}

/** True for the rejection opossum gives, without calling the action, while the breaker is open. */
export function isBreakerOpen(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'EOPENBREAKER';
}

/**
 * Turns the events of one forwarded call into a promise the breaker reads:
 * status < 500 resolves; 5xx, a network error or a timeout rejects. The
 * first event wins, so later events (for example the client closing after a
 * full response) change nothing.
 */
export class UpstreamOutcome {
  readonly promise: Promise<void>;
  private settle!: (err?: Error) => void;

  constructor() {
    this.promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      this.settle = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
    });
    // Marks the rejection as handled even if no breaker ever reads it (for
    // example when the breaker was open), so it can never become an
    // unhandled rejection. The breaker still sees it through `promise`.
    this.promise.catch(() => undefined);
  }

  response(status: number): void {
    this.settle(status >= 500 ? new UpstreamServerError(status) : undefined);
  }

  error(err: Error): void {
    this.settle(err);
  }

  clientAborted(): void {
    this.settle(new ClientAbortedError('client closed the connection'));
  }
}

import { Injectable } from '@nestjs/common';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import type { Caller } from '../auth/caller-auth';
import type { RateLimitSettings } from '../registry/provider-config';
import { RegistryService } from '../registry/registry.service';

export type RateLimitDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

/**
 * Per-caller request budget, so one noisy or compromised caller cannot use up
 * a provider (or trip its circuit breaker) for everyone else.
 *
 * The counters live in this process: with several gateway replicas the
 * effective limit is N times higher. RateLimiterMemory can be swapped for a
 * shared store (for example RateLimiterRedis) later, because both are
 * RateLimiterAbstract and `consume` is already async.
 */
@Injectable()
export class RateLimitService {
  /** One limiter per distinct setting; the key (caller name) keeps counts apart. */
  private readonly limiters = new Map<string, RateLimiterMemory>();

  constructor(private readonly registry: RegistryService) {}

  /** Counts one request for the caller. Not-ok means the caller is over its limit. */
  async consume(caller: Caller): Promise<RateLimitDecision> {
    const settings = this.settingsFor(caller);
    try {
      await this.limiterFor(settings).consume(caller.name);
      return { ok: true };
    } catch (err) {
      // The library rejects with a RateLimiterRes when over the limit; anything
      // else is a real failure and must not look like a rate limit.
      if (!(err instanceof RateLimiterRes)) throw err;
      // Whole seconds, rounded up, and at least 1 so a client never retries at once.
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(err.msBeforeNext / 1000)) };
    }
  }

  private settingsFor(caller: Caller): RateLimitSettings {
    return this.registry.callers.get(caller.name)?.rateLimit ?? this.registry.defaultRateLimit;
  }

  private limiterFor({ points, durationSeconds }: RateLimitSettings): RateLimiterMemory {
    const id = `${points}/${durationSeconds}`;
    let limiter = this.limiters.get(id);
    if (!limiter) {
      limiter = new RateLimiterMemory({ points, duration: durationSeconds });
      this.limiters.set(id, limiter);
    }
    return limiter;
  }
}

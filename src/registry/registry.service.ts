import { Inject, Injectable, Logger } from '@nestjs/common';
import { loadRegistry } from './load-registry';
import type { CallerConfig, ProviderConfig, RateLimitSettings, Registry } from './provider-config';
import { REGISTRY_OPTIONS, type RegistryOptions } from './registry.options';

/**
 * The validated provider and caller registry. It loads in the constructor,
 * so a bad config stops the app at startup, not on the first request.
 */
@Injectable()
export class RegistryService {
  private readonly registry: Registry;

  constructor(@Inject(REGISTRY_OPTIONS) options: RegistryOptions) {
    this.registry = loadRegistry(options.configPath);
    const providers = this.providers;
    // Names and hosts only: never tokens, hashes or keys.
    new Logger('Registry').log(
      `loaded ${providers.length} provider(s): ${providers
        .map((p) => `${p.name} -> ${p.upstream.host}`)
        .join(', ')}; ${this.registry.callers.size} caller(s): ${[
        ...this.registry.callers.keys(),
      ].join(', ')}`,
    );
  }

  get providers(): readonly ProviderConfig[] {
    return [...this.registry.providers.values()];
  }

  /** The limit for callers that do not set their own. */
  get defaultRateLimit(): RateLimitSettings {
    return this.registry.defaults.rateLimit;
  }

  /** Headers the caller's gateway token may arrive in (lower case). */
  get callerTokenHeaders(): readonly string[] {
    return this.registry.gateway.callerTokenHeaders;
  }

  get callers(): ReadonlyMap<string, CallerConfig> {
    return this.registry.callers;
  }

  findProvider(name: string): ProviderConfig | undefined {
    return this.registry.providers.get(name);
  }
}

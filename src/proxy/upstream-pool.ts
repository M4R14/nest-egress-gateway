import type { Agent } from 'node:http';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Registry } from '../registry/provider-config';
import { REGISTRY } from '../registry/registry.token';
import { createCircuitBreaker, type ProviderBreaker } from './circuit-breaker';
import { createUpstreamAgent } from './upstream-agent';

export interface UpstreamResources {
  /** Carries the provider's IP policy in its lookup. */
  agent: Agent;
  breaker: ProviderBreaker;
}

/**
 * The connection agent and circuit breaker of every provider. A provider of
 * its own, not part of the middleware, because Nest runs lifecycle hooks on
 * providers only, and both hold sockets or timers to release on shutdown.
 */
@Injectable()
export class UpstreamPool implements OnModuleDestroy {
  private readonly logger = new Logger('Upstream');
  private readonly resources = new Map<string, UpstreamResources>();

  constructor(@Inject(REGISTRY) registry: Registry) {
    for (const provider of registry.providers.values()) {
      const breaker = createCircuitBreaker(provider.circuitBreaker);
      const name = provider.name;
      breaker.on('open', () => this.logger.warn(`provider "${name}" circuit opened`));
      breaker.on('halfOpen', () =>
        this.logger.log(`provider "${name}" circuit half-open; letting one call through`),
      );
      breaker.on('close', () => this.logger.log(`provider "${name}" circuit closed`));
      this.resources.set(name, {
        agent: createUpstreamAgent(provider.upstream, provider.allowPrivateNetwork),
        breaker,
      });
    }
  }

  get(providerName: string): UpstreamResources | undefined {
    return this.resources.get(providerName);
  }

  onModuleDestroy(): void {
    for (const { agent, breaker } of this.resources.values()) {
      breaker.shutdown();
      agent.destroy();
    }
  }
}

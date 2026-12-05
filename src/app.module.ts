import {
  type DynamicModule,
  Logger,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common';
import { AuditLogger } from './audit/audit-logger';
import { CALLER_AUTH, type CallerAuth } from './auth/caller-auth';
import { StaticTokenCallerAuth } from './auth/static-token-caller-auth';
import { HealthController } from './health/health.controller';
import { EnvKeyProvider } from './keys/env-key-provider';
import { KEY_PROVIDER, type KeyProvider } from './keys/key-provider';
import { EgressProxyMiddleware } from './proxy/egress-proxy.middleware';
import { UpstreamPool } from './proxy/upstream-pool';
import { loadRegistry } from './registry/load-registry';
import type { Registry } from './registry/provider-config';
import { REGISTRY } from './registry/registry.token';

export interface AppOptions {
  /** Path to the provider registry YAML. */
  configPath: string;
  /** Defaults to an EnvKeyProvider over process.env. */
  keyProvider?: KeyProvider;
  /** Defaults to JSON lines on stdout. */
  auditLogger?: AuditLogger;
}

@Module({})
export class AppModule implements NestModule {
  static forRoot(options: AppOptions): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController],
      providers: [
        { provide: KEY_PROVIDER, useValue: options.keyProvider ?? new EnvKeyProvider() },
        { provide: AuditLogger, useValue: options.auditLogger ?? new AuditLogger() },
        {
          provide: REGISTRY,
          inject: [KEY_PROVIDER],
          // Fail at startup, not on the first request, when the config or a key is wrong.
          useFactory: async (keys: KeyProvider): Promise<Registry> => {
            const registry = loadRegistry(options.configPath);
            const providers = [...registry.providers.values()];
            await keys.verify(providers.map((p) => p.auth.key));
            // Names and hosts only: never tokens, hashes or keys.
            new Logger('Registry').log(
              `loaded ${providers.length} provider(s): ${providers
                .map((p) => `${p.name} -> ${p.upstream.host}`)
                .join(', ')}; ${registry.callers.size} caller(s): ${[
                ...registry.callers.keys(),
              ].join(', ')}`,
            );
            return registry;
          },
        },
        {
          provide: CALLER_AUTH,
          inject: [REGISTRY],
          useFactory: (registry: Registry): CallerAuth =>
            new StaticTokenCallerAuth(registry.callers),
        },
        UpstreamPool,
        // EgressProxyMiddleware is not listed here: Nest builds middleware
        // on its own, and listing it would build a second, unused copy.
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(EgressProxyMiddleware)
      .exclude({ path: 'healthz', method: RequestMethod.GET })
      .forRoutes({ path: '{*path}', method: RequestMethod.ALL });
  }
}

import { type DynamicModule, Module } from '@nestjs/common';
import { AuditLogger } from './audit/audit-logger';
import { AuditModule } from './audit/audit.module';
import { HealthController } from './health/health.controller';
import type { KeyProvider } from './keys/key-provider';
import { KeysModule } from './keys/keys.module';
import { ProxyModule } from './proxy/proxy.module';
import { RegistryModule } from './registry/registry.module';

export interface AppOptions {
  /** Path to the provider registry YAML. */
  configPath: string;
  /** Defaults to an EnvKeyProvider over process.env. */
  keyProvider?: KeyProvider;
  /** Defaults to JSON lines on stdout. */
  auditLogger?: AuditLogger;
}

/** Only wiring: the options go to the feature modules that own them. */
@Module({})
export class AppModule {
  static forRoot(options: AppOptions): DynamicModule {
    return {
      module: AppModule,
      imports: [
        RegistryModule.forRoot({ configPath: options.configPath }),
        KeysModule.forRoot({ keyProvider: options.keyProvider }),
        AuditModule.forRoot({ auditLogger: options.auditLogger }),
        ProxyModule,
      ],
      controllers: [HealthController],
    };
  }
}

import { type DynamicModule, Module } from '@nestjs/common';
import { AuditLogger } from './audit-logger';
import { AuditService } from './audit.service';

export interface AuditOptions {
  /** Defaults to JSON lines on stdout. */
  auditLogger?: AuditLogger;
}

@Module({})
export class AuditModule {
  /** Global for the same reason as RegistryModule: the logger is an option. */
  static forRoot(options: AuditOptions = {}): DynamicModule {
    return {
      module: AuditModule,
      global: true,
      providers: [
        { provide: AuditLogger, useValue: options.auditLogger ?? new AuditLogger() },
        AuditService,
      ],
      exports: [AuditService],
    };
  }
}

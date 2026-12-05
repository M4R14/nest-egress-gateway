import { type DynamicModule, Module } from '@nestjs/common';
import { SHUTDOWN_OPTIONS, type ShutdownOptions, shutdownOptionsFrom } from './shutdown.options';
import { ShutdownService } from './shutdown.service';

@Module({})
export class ShutdownModule {
  /**
   * Global because the proxy and the health check both read the state.
   * Values left out come from EGRESS_SHUTDOWN_DELAY_MS and EGRESS_SHUTDOWN_GRACE_MS.
   */
  static forRoot(options: { shutdown?: Partial<ShutdownOptions> } = {}): DynamicModule {
    return {
      module: ShutdownModule,
      global: true,
      providers: [
        { provide: SHUTDOWN_OPTIONS, useValue: shutdownOptionsFrom(process.env, options.shutdown) },
        ShutdownService,
      ],
      exports: [ShutdownService],
    };
  }
}

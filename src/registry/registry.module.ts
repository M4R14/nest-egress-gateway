import { type DynamicModule, Module } from '@nestjs/common';
import { REGISTRY_OPTIONS, type RegistryOptions } from './registry.options';
import { RegistryService } from './registry.service';

@Module({})
export class RegistryModule {
  /**
   * Global because it carries the config path: a second import of the plain
   * class would be a different, option-less module instance.
   */
  static forRoot(options: RegistryOptions): DynamicModule {
    return {
      module: RegistryModule,
      global: true,
      providers: [{ provide: REGISTRY_OPTIONS, useValue: options }, RegistryService],
      exports: [RegistryService],
    };
  }
}

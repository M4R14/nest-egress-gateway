import { type DynamicModule, Module } from '@nestjs/common';
import { EnvKeyProvider } from './env-key-provider';
import { KEY_PROVIDER, type KeyProvider } from './key-provider';
import { KeyService } from './key.service';

export interface KeysOptions {
  /** Defaults to an EnvKeyProvider over process.env. */
  keyProvider?: KeyProvider;
}

@Module({})
export class KeysModule {
  /** Global for the same reason as RegistryModule: the key provider is an option. */
  static forRoot(options: KeysOptions = {}): DynamicModule {
    return {
      module: KeysModule,
      global: true,
      providers: [
        { provide: KEY_PROVIDER, useValue: options.keyProvider ?? new EnvKeyProvider() },
        KeyService,
      ],
      exports: [KeyService],
    };
  }
}

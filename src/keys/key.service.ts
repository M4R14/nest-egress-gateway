import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ProviderConfig } from '../registry/provider-config';
import { RegistryService } from '../registry/registry.service';
import { KEY_PROVIDER, type KeyProvider } from './key-provider';

/** Provider keys, fetched through the pluggable KeyProvider. */
@Injectable()
export class KeyService implements OnModuleInit {
  constructor(
    @Inject(KEY_PROVIDER) private readonly keyProvider: KeyProvider,
    private readonly registry: RegistryService,
  ) {}

  /** Fail at startup, not on the first request, when a key is missing. */
  async onModuleInit(): Promise<void> {
    await this.verify();
  }

  /** Checks that every key the registry needs can be read. Throws with names only. */
  verify(): Promise<void> {
    return this.keyProvider.verify(this.registry.providers.map((p) => p.auth.key));
  }

  /** The provider's key for one request. Never log the result. */
  getKey(provider: ProviderConfig): Promise<string> {
    return this.keyProvider.getKey(provider.auth.key);
  }
}

import { Module } from '@nestjs/common';
import { RegistryService } from '../registry/registry.service';
import { CALLER_AUTH, type CallerAuth } from './caller-auth';
import { CallerAuthService } from './caller-auth.service';
import { StaticTokenCallerAuth } from './static-token-caller-auth';

@Module({
  providers: [
    {
      // The seam: swap this factory for a JWT implementation later.
      provide: CALLER_AUTH,
      inject: [RegistryService],
      useFactory: (registry: RegistryService): CallerAuth =>
        new StaticTokenCallerAuth(registry.callers, registry.callerTokenHeaders),
    },
    CallerAuthService,
  ],
  exports: [CallerAuthService],
})
export class AuthModule {}

import { Module } from '@nestjs/common';
import { RateLimitService } from './rate-limit.service';

// RegistryService comes from the global RegistryModule.
@Module({
  providers: [RateLimitService],
  exports: [RateLimitService],
})
export class RateLimitModule {}

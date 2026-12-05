import { type MiddlewareConsumer, Module, type NestModule, RequestMethod } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PolicyModule } from '../policy/policy.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { UpstreamModule } from '../upstream/upstream.module';
import { EgressProxyMiddleware } from './egress-proxy.middleware';
import { ProxyService } from './proxy.service';

// Registry, keys and audit are global modules (they carry the app options).
@Module({
  imports: [AuthModule, RateLimitModule, PolicyModule, UpstreamModule],
  providers: [ProxyService],
  exports: [ProxyService],
})
export class ProxyModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // EgressProxyMiddleware is not a provider: Nest builds middleware on
    // its own, and listing it would build a second, unused copy.
    consumer
      .apply(EgressProxyMiddleware)
      .exclude({ path: 'healthz', method: RequestMethod.GET })
      .forRoutes({ path: '{*path}', method: RequestMethod.ALL });
  }
}

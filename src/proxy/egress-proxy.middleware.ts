import type { ServerResponse } from 'node:http';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import { type ProxyRequest, ProxyService } from './proxy.service';

/**
 * Thin adapter between Nest/Express and ProxyService. Nest builds middleware
 * itself and never calls lifecycle hooks on it, so nothing but the hand-off
 * lives here.
 */
@Injectable()
export class EgressProxyMiddleware implements NestMiddleware {
  constructor(private readonly proxy: ProxyService) {}

  use(req: ProxyRequest, res: ServerResponse): Promise<void> {
    return this.proxy.handle(req, res);
  }
}

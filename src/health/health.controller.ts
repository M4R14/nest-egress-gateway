import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ShutdownService } from '../shutdown/shutdown.service';

@Controller('healthz')
export class HealthController {
  constructor(private readonly shutdown: ShutdownService) {}

  /** 503 once shutdown has started, so a load balancer stops sending traffic here. */
  @Get()
  check(): { status: 'ok' } {
    if (this.shutdown.draining) throw new ServiceUnavailableException({ status: 'draining' });
    return { status: 'ok' };
  }
}

import type { IncomingHttpHeaders } from 'node:http';
import { Inject, Injectable } from '@nestjs/common';
import { CALLER_AUTH, type Caller, type CallerAuth } from './caller-auth';

/**
 * Who is calling. It only delegates to the CALLER_AUTH implementation, so
 * JWT auth can replace static tokens by changing one provider in AuthModule.
 */
@Injectable()
export class CallerAuthService {
  constructor(@Inject(CALLER_AUTH) private readonly auth: CallerAuth) {}

  authenticate(headers: IncomingHttpHeaders): Caller | undefined {
    return this.auth.authenticate(headers);
  }
}

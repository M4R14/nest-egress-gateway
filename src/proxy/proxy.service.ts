import type { IncomingMessage, ServerResponse } from 'node:http';
import { Injectable, Logger } from '@nestjs/common';
import { type AuditRecord, AuditService } from '../audit/audit.service';
import { CallerAuthService } from '../auth/caller-auth.service';
import { KeyService } from '../keys/key.service';
import { AccessPolicyService } from '../policy/access-policy.service';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import { RegistryService } from '../registry/registry.service';
import { ShutdownService } from '../shutdown/shutdown.service';
import { UpstreamService } from '../upstream/upstream.service';
import { type EgressErrorCode, sendEgressError } from './egress-error';
import { splitPath } from './split-path';

export type ProxyRequest = IncomingMessage & { originalUrl?: string };

/**
 * Forwards /:provider/* to that provider's fixed upstream and adds the
 * provider's key. This service only orchestrates; each step lives in its
 * own service.
 *
 * Checks run in this order: shutting down (503), caller token (401), rate limit (429),
 * path shape (400/404),
 * provider exists (404), caller allowed (403), path allowed (403), method allowed (403),
 * key (503), circuit breaker (503), then the call itself: blocked address (502),
 * timeout (504), unreachable (502).
 */
@Injectable()
export class ProxyService {
  private readonly logger = new Logger('Proxy');

  constructor(
    private readonly audit: AuditService,
    private readonly auth: CallerAuthService,
    private readonly rateLimit: RateLimitService,
    private readonly registry: RegistryService,
    private readonly policy: AccessPolicyService,
    private readonly keys: KeyService,
    private readonly upstream: UpstreamService,
    private readonly shutdown: ShutdownService,
  ) {}

  async handle(req: ProxyRequest, res: ServerResponse): Promise<void> {
    // 1. Request id and the audit line, before anything can fail.
    const record = this.audit.start(req, res);
    const fail = (
      status: number,
      code: EgressErrorCode,
      message: string,
      extraHeaders?: Record<string, string>,
    ) => this.fail(record, res, status, code, message, extraHeaders);

    // 1b. A gateway that is shutting down takes no new work: the caller should
    // retry on another instance, and the connection is closed so it must.
    // The count starts in the same tick as this check (see ShutdownService.track).
    if (this.shutdown.refusing) {
      fail(503, 'shutting_down', 'gateway is shutting down; retry on another instance', {
        connection: 'close',
      });
      return;
    }
    this.shutdown.track(res);

    // 2. Before anything else, so a client without a token learns nothing,
    // not even which providers exist.
    const caller = this.auth.authenticate(req.headers);
    if (!caller) {
      fail(401, 'unauthenticated', 'missing or invalid gateway token', {
        'www-authenticate': 'Bearer',
      });
      return;
    }
    record.caller = caller.name;

    // 3. Rate limit, before anything that could reach a provider or its
    // breaker. It runs after authentication because the limit is per caller.
    const limit = await this.rateLimit.consume(caller);
    if (!limit.ok) {
      fail(429, 'rate_limited', `rate limit exceeded; retry in ${limit.retryAfterSeconds}s`, {
        'retry-after': String(limit.retryAfterSeconds),
      });
      return;
    }

    // 4. Path shape.
    const split = splitPath(req.originalUrl ?? req.url ?? '/');
    if (!split.ok) {
      if (split.reason === 'dot_segment') {
        fail(400, 'invalid_path', 'path must not contain dot segments');
      } else {
        fail(404, 'unknown_provider', 'no provider in path');
      }
      return;
    }

    // 5. Provider lookup.
    const provider = this.registry.findProvider(split.provider);
    if (!provider) {
      // The name is caller input; echoing it would reflect it into the response.
      fail(404, 'unknown_provider', 'unknown provider');
      return;
    }
    record.provider = provider.name;

    // 6. Allowlists: caller, then path, then method.
    const decision = this.policy.check(caller, provider, split.path, req.method ?? '');
    if (!decision.ok) {
      fail(403, decision.code, decision.message);
      return;
    }

    // 7. The provider key.
    let key: string;
    try {
      key = await this.keys.getKey(provider);
    } catch (err) {
      this.logger.error(
        `key for provider "${provider.name}" unavailable: ${(err as Error).message}`,
      );
      fail(503, 'key_unavailable', `key for provider "${provider.name}" unavailable`);
      return;
    }

    // 8. Forward through the breaker; the audit line is written when the
    // response ends (see AuditService.start).
    req.url = split.rest;
    const result = await this.upstream.forward(req, res, {
      provider,
      key,
      requestId: record.requestId,
      fail: (status, code, message) => fail(status, code, message),
    });
    if (result === 'circuit_open') {
      fail(503, 'upstream_circuit_open', `provider "${provider.name}" is failing; try again later`);
    }
  }

  private fail(
    record: AuditRecord,
    res: ServerResponse,
    status: number,
    code: EgressErrorCode,
    message: string,
    extraHeaders?: Record<string, string>,
  ): void {
    record.egressError = code;
    sendEgressError(res, status, code, message, extraHeaders);
  }
}

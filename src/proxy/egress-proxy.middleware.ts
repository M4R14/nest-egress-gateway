import type { Agent, IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import {
  createProxyMiddleware,
  debugProxyErrorsPlugin,
  proxyEventsPlugin,
  type RequestHandler,
} from 'http-proxy-middleware';
import { AuditLogger, auditPath } from '../audit/audit-logger';
import { REQUEST_ID_HEADER, requestIdFrom } from '../audit/request-id';
import { CALLER_AUTH, type CallerAuth } from '../auth/caller-auth';
import { KEY_PROVIDER, type KeyProvider } from '../keys/key-provider';
import { matchesAnyPath } from '../registry/path-pattern';
import type { ProviderConfig, Registry } from '../registry/provider-config';
import { REGISTRY } from '../registry/registry.token';
import { isBreakerOpen, type ProviderBreaker, UpstreamOutcome } from './circuit-breaker';
import { EGRESS_ERROR_HEADER, type EgressErrorCode, sendEgressError } from './egress-error';
import { splitPath } from './split-path';
import { isUpstreamBlocked } from './upstream-agent';
import { UpstreamPool } from './upstream-pool';

type Req = IncomingMessage & { originalUrl?: string };

/**
 * Incoming headers that are never forwarded: they carry the caller's
 * credentials for the gateway (or for something else), not for the provider.
 */
const STRIPPED_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-egress-token'];

/** What the gateway knows about one in-flight request. Kept off the request object. */
interface RequestContext {
  requestId: string;
  /** Names only, for the audit log; never a token. */
  caller: string | null;
  provider: string | null;
  /** The code the gateway itself set, so a provider cannot forge it in the audit log. */
  egressError: EgressErrorCode | null;
  /** The provider key, removed as soon as it is on the outgoing request. */
  key?: string;
  outcome?: UpstreamOutcome;
  timedOut: boolean;
}

interface Upstream {
  proxy: RequestHandler;
  breaker: ProviderBreaker;
}

/**
 * Forwards /:provider/* to that provider's fixed upstream and adds the
 * provider's key. The upstream never comes from the request.
 *
 * Checks run in this order: caller token (401), path shape (400/404),
 * provider exists (404), caller allowed (403), path allowed (403), key (503),
 * circuit breaker (503), then the call itself: blocked address (502),
 * timeout (504), unreachable (502).
 */
@Injectable()
export class EgressProxyMiddleware implements NestMiddleware {
  private readonly logger = new Logger(EgressProxyMiddleware.name);
  private readonly upstreams = new Map<string, Upstream>();
  private readonly contexts = new WeakMap<IncomingMessage, RequestContext>();

  constructor(
    @Inject(REGISTRY) private readonly registry: Registry,
    @Inject(KEY_PROVIDER) private readonly keyProvider: KeyProvider,
    @Inject(CALLER_AUTH) private readonly callerAuth: CallerAuth,
    @Inject(AuditLogger) private readonly audit: AuditLogger,
    @Inject(UpstreamPool) pool: UpstreamPool,
  ) {
    for (const provider of registry.providers.values()) {
      const resources = pool.get(provider.name);
      if (!resources) throw new Error(`no upstream resources for provider "${provider.name}"`);
      this.upstreams.set(provider.name, {
        proxy: this.buildProxy(provider, resources.agent),
        breaker: resources.breaker,
      });
    }
  }

  async use(req: Req, res: ServerResponse): Promise<void> {
    const ctx = this.begin(req, res);

    // Before anything else, so a client without a token learns nothing,
    // not even which providers exist.
    const caller = this.callerAuth.authenticate(req.headers);
    if (!caller) {
      this.fail(ctx, res, 401, 'unauthenticated', 'missing or invalid gateway token', {
        'www-authenticate': 'Bearer',
      });
      return;
    }
    ctx.caller = caller.name;

    const split = splitPath(req.originalUrl ?? req.url ?? '/');
    if (!split.ok) {
      if (split.reason === 'dot_segment') {
        this.fail(ctx, res, 400, 'invalid_path', 'path must not contain dot segments');
      } else {
        this.fail(ctx, res, 404, 'unknown_provider', 'no provider in path');
      }
      return;
    }

    const provider = this.registry.providers.get(split.provider);
    const upstream = this.upstreams.get(split.provider);
    if (!provider || !upstream) {
      this.fail(ctx, res, 404, 'unknown_provider', `unknown provider "${split.provider}"`);
      return;
    }
    ctx.provider = provider.name;

    if (!provider.allowedCallers.has(caller.name)) {
      this.fail(
        ctx,
        res,
        403,
        'caller_not_allowed',
        `caller "${caller.name}" may not use provider "${provider.name}"`,
      );
      return;
    }

    if (!matchesAnyPath(provider.allowedPaths, split.path)) {
      // The path is not echoed: it is caller input and may be long or odd.
      this.fail(
        ctx,
        res,
        403,
        'path_not_allowed',
        `path not allowed for provider "${provider.name}"`,
      );
      return;
    }

    try {
      ctx.key = await this.keyProvider.getKey(provider.auth.key);
    } catch (err) {
      this.logger.error(
        `key for provider "${provider.name}" unavailable: ${(err as Error).message}`,
      );
      this.fail(
        ctx,
        res,
        503,
        'key_unavailable',
        `key for provider "${provider.name}" unavailable`,
      );
      return;
    }

    req.url = split.rest;
    await this.forward(ctx, provider, upstream, req, res);
  }

  /**
   * Sends the request through the provider's breaker. The breaker only
   * observes: the provider's response, 5xx included, streams to the client
   * unchanged, and nothing is retried.
   */
  private async forward(
    ctx: RequestContext,
    provider: ProviderConfig,
    upstream: Upstream,
    req: Req,
    res: ServerResponse,
  ): Promise<void> {
    try {
      await upstream.breaker.fire(() => {
        const outcome = new UpstreamOutcome();
        ctx.outcome = outcome;
        // Only counts if it comes before the provider's answer.
        res.once('close', () => outcome.clientAborted());
        void upstream.proxy(req, res, (err?: unknown) => {
          // http-proxy-middleware reports setup failures here instead of throwing.
          if (err === undefined) return;
          outcome.error(err instanceof Error ? err : new Error('proxy setup failed'));
          delete ctx.key;
          this.logger.warn(`provider "${provider.name}" proxy setup failed`);
          this.fail(
            ctx,
            res,
            502,
            'upstream_unreachable',
            `provider "${provider.name}" unreachable`,
          );
        });
        return outcome.promise;
      });
    } catch (err) {
      // Every other rejection (5xx, network error, timeout, client abort)
      // was already answered by the proxy, or is still streaming: only the
      // open breaker is answered here, and it never contacted the provider.
      if (isBreakerOpen(err)) {
        delete ctx.key;
        this.fail(
          ctx,
          res,
          503,
          'upstream_circuit_open',
          `provider "${provider.name}" is failing; try again later`,
        );
      }
    }
  }

  /** Sets up the request id and the one audit line this request will produce. */
  private begin(req: Req, res: ServerResponse): RequestContext {
    const started = performance.now();
    const ts = new Date().toISOString();
    const method = req.method ?? 'GET';
    const path = auditPath(req.originalUrl ?? req.url ?? '/');
    const ctx: RequestContext = {
      requestId: requestIdFrom(req.headers[REQUEST_ID_HEADER]),
      caller: null,
      provider: null,
      egressError: null,
      timedOut: false,
    };
    this.contexts.set(req, ctx);
    // Set now so gateway errors carry it; provider responses get it in proxyRes.
    res.setHeader(REQUEST_ID_HEADER, ctx.requestId);

    let logged = false;
    const log = () => {
      if (logged) return;
      logged = true;
      this.audit.log({
        ts,
        requestId: ctx.requestId,
        caller: ctx.caller,
        provider: ctx.provider,
        method,
        path,
        status: res.headersSent ? res.statusCode : null,
        durationMs: Math.round(performance.now() - started),
        egressError: ctx.egressError,
        aborted: !res.writableFinished,
      });
    };
    res.once('finish', log);
    res.once('close', log);
    return ctx;
  }

  private fail(
    ctx: RequestContext | undefined,
    res: ServerResponse,
    status: number,
    code: EgressErrorCode,
    message: string,
    extraHeaders?: Record<string, string>,
  ): void {
    if (ctx) ctx.egressError = code;
    sendEgressError(res, status, code, message, extraHeaders);
  }

  private buildProxy(provider: ProviderConfig, agent: Agent): RequestHandler {
    const { auth } = provider;
    return createProxyMiddleware<IncomingMessage, ServerResponse>({
      target: provider.upstream.toString(),
      // Its lookup checks every resolved address against the IP policy.
      agent,
      changeOrigin: true,
      xfwd: false,
      // Keep event wiring, drop the default logger and error page: the
      // gateway writes its own errors and must not log full URLs.
      ejectPlugins: true,
      plugins: [debugProxyErrorsPlugin, proxyEventsPlugin],
      on: {
        proxyReq: (proxyReq, req) => {
          const ctx = this.contexts.get(req);
          const key = ctx?.key;
          if (ctx) delete ctx.key;
          if (!ctx || key === undefined) {
            proxyReq.destroy(new Error('key missing for request'));
            return;
          }
          // Replaces whatever the caller sent, valid or not.
          proxyReq.setHeader(REQUEST_ID_HEADER, ctx.requestId);
          // Remove first, then set: when the provider's own auth header is
          // Authorization, only the provider key may reach it.
          for (const name of STRIPPED_HEADERS) proxyReq.removeHeader(name);
          proxyReq.setHeader(auth.name, auth.prefix + key);
          proxyReq.setTimeout(provider.timeoutMs, () => {
            ctx.timedOut = true;
            proxyReq.destroy(new Error('upstream idle timeout'));
          });
        },
        proxyRes: (proxyRes, req) => {
          const ctx = this.contexts.get(req);
          if (!ctx) return;
          // The gateway's id wins over one the provider may send, so the
          // caller can match the response to the audit log.
          proxyRes.headers[REQUEST_ID_HEADER] = ctx.requestId;
          // A provider must not pass its own response off as a gateway error.
          delete proxyRes.headers[EGRESS_ERROR_HEADER];
          ctx.outcome?.response(proxyRes.statusCode ?? 502);
        },
        error: (err, req, res) => {
          const ctx = this.contexts.get(req);
          if (ctx) {
            delete ctx.key;
            ctx.outcome?.error(err);
          }
          if (!('writeHead' in res)) {
            res.destroy();
            return;
          }
          if (ctx?.timedOut) {
            this.logger.warn(
              `provider "${provider.name}" timed out after ${provider.timeoutMs} ms`,
            );
            this.fail(ctx, res, 504, 'upstream_timeout', `provider "${provider.name}" timed out`);
            return;
          }
          if (isUpstreamBlocked(err)) {
            // The reason only ("resolved to a link-local address"), never the URL.
            this.logger.warn(`provider "${provider.name}" blocked: ${err.message}`);
            this.fail(
              ctx,
              res,
              502,
              'upstream_blocked',
              `provider "${provider.name}" upstream address is not allowed`,
            );
            return;
          }
          const code = (err as NodeJS.ErrnoException).code ?? err.message;
          this.logger.warn(`provider "${provider.name}" unreachable: ${code}`);
          this.fail(
            ctx,
            res,
            502,
            'upstream_unreachable',
            `provider "${provider.name}" unreachable`,
          );
        },
      },
    });
  }
}

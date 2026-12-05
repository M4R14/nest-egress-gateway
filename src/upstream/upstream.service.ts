import type { Agent, IncomingMessage, ServerResponse } from 'node:http';
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import {
  createProxyMiddleware,
  debugProxyErrorsPlugin,
  proxyEventsPlugin,
  type RequestHandler,
} from 'http-proxy-middleware';
import { REQUEST_ID_HEADER } from '../audit/request-id';
import { EGRESS_ERROR_HEADER, type EgressErrorCode, sendEgressError } from '../proxy/egress-error';
import type { ProviderConfig } from '../registry/provider-config';
import { RegistryService } from '../registry/registry.service';
import {
  createCircuitBreaker,
  isBreakerOpen,
  type ProviderBreaker,
  UpstreamOutcome,
} from './circuit-breaker';
import { createUpstreamAgent, isUpstreamBlocked } from './upstream-agent';

/**
 * Incoming headers that are never forwarded: they carry the caller's
 * credentials for the gateway (or for something else), not for the provider.
 * The headers the registry names as token carriers are added to these.
 */
const ALWAYS_STRIPPED_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-egress-token',
];

/** Everything forward() needs to know about one request. */
export interface ForwardRequest {
  provider: ProviderConfig;
  /** The provider key. Held off the request object and dropped once it is on the wire. */
  key: string;
  requestId: string;
  /** Sends a gateway error to the client and records its code for the audit line. */
  fail(status: number, code: EgressErrorCode, message: string): void;
}

/** 'circuit_open' means the provider was not contacted and nothing was sent. */
export type ForwardResult = 'forwarded' | 'circuit_open';

/** What the proxy event handlers need about one in-flight request. */
interface InFlight extends Omit<ForwardRequest, 'key'> {
  outcome?: UpstreamOutcome;
  timedOut: boolean;
  /** Removed as soon as it is on the outgoing request. */
  key?: string;
}

interface Upstream {
  agent: Agent;
  breaker: ProviderBreaker;
  proxy: RequestHandler;
}

/**
 * Everything that talks to providers: the connection agent (SSRF guard),
 * the circuit breaker and the reverse proxy of each one. The upstream never
 * comes from the request. It is an injectable service, not part of the
 * middleware, because Nest runs lifecycle hooks on providers only, and the
 * agents and breakers hold sockets and timers to release on shutdown (after
 * ShutdownService has let in-flight requests finish).
 */
@Injectable()
export class UpstreamService implements OnApplicationShutdown {
  private readonly logger = new Logger('Upstream');
  private readonly upstreams = new Map<string, Upstream>();
  /** Keyed by request so the key never sits on the request object itself. */
  private readonly inFlight = new WeakMap<IncomingMessage, InFlight>();
  /** Fixed at startup, so a header the caller can send a token in is always removed. */
  private readonly strippedHeaders: readonly string[];

  constructor(registry: RegistryService) {
    this.strippedHeaders = [
      ...new Set([...ALWAYS_STRIPPED_HEADERS, ...registry.callerTokenHeaders]),
    ];
    for (const provider of registry.providers) {
      const breaker = createCircuitBreaker(provider.circuitBreaker);
      const name = provider.name;
      breaker.on('open', () => this.logger.warn(`provider "${name}" circuit opened`));
      breaker.on('halfOpen', () =>
        this.logger.log(`provider "${name}" circuit half-open; letting one call through`),
      );
      breaker.on('close', () => this.logger.log(`provider "${name}" circuit closed`));
      const agent = createUpstreamAgent(provider.upstream, provider.allowPrivateNetwork);
      this.upstreams.set(name, { agent, breaker, proxy: this.buildProxy(provider, agent) });
    }
  }

  /**
   * Sends the request through the provider's breaker. The breaker only
   * observes: the provider's response, 5xx included, streams to the client
   * unchanged, and nothing is retried. Setup and network failures are
   * answered through `request.fail`; only an open breaker is returned.
   */
  async forward(
    req: IncomingMessage,
    res: ServerResponse,
    request: ForwardRequest,
  ): Promise<ForwardResult> {
    const { provider } = request;
    const upstream = this.upstreams.get(provider.name);
    if (!upstream) throw new Error(`no upstream resources for provider "${provider.name}"`);
    const state: InFlight = { ...request, timedOut: false };
    this.inFlight.set(req, state);

    try {
      await upstream.breaker.fire(() => {
        const outcome = new UpstreamOutcome();
        state.outcome = outcome;
        // Only counts if it comes before the provider's answer.
        res.once('close', () => outcome.clientAborted());
        void upstream.proxy(req, res, (err?: unknown) => {
          // http-proxy-middleware reports setup failures here instead of throwing.
          if (err === undefined) return;
          outcome.error(err instanceof Error ? err : new Error('proxy setup failed'));
          delete state.key;
          this.logger.warn(`provider "${provider.name}" proxy setup failed`);
          request.fail(502, 'upstream_unreachable', `provider "${provider.name}" unreachable`);
        });
        return outcome.promise;
      });
    } catch (err) {
      // Every other rejection (5xx, network error, timeout, client abort)
      // was already answered by the proxy, or is still streaming: only the
      // open breaker is reported here, and it never contacted the provider.
      if (isBreakerOpen(err)) {
        delete state.key;
        return 'circuit_open';
      }
    }
    return 'forwarded';
  }

  /**
   * Not onModuleDestroy: Nest runs that first, and ShutdownService waits for
   * in-flight requests there. Agents are destroyed only after it is done.
   */
  onApplicationShutdown(): void {
    for (const { agent, breaker } of this.upstreams.values()) {
      breaker.shutdown();
      agent.destroy();
    }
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
          const state = this.inFlight.get(req);
          const key = state?.key;
          if (state) delete state.key;
          if (!state || key === undefined) {
            proxyReq.destroy(new Error('key missing for request'));
            return;
          }
          // Replaces whatever the caller sent, valid or not.
          proxyReq.setHeader(REQUEST_ID_HEADER, state.requestId);
          // Remove first, then set: when the provider's own auth header is
          // Authorization, only the provider key may reach it.
          for (const name of this.strippedHeaders) proxyReq.removeHeader(name);
          proxyReq.setHeader(auth.name, auth.prefix + key);
          proxyReq.setTimeout(provider.timeoutMs, () => {
            state.timedOut = true;
            proxyReq.destroy(new Error('upstream idle timeout'));
          });
        },
        proxyRes: (proxyRes, req) => {
          const state = this.inFlight.get(req);
          if (!state) return;
          // The gateway's id wins over one the provider may send, so the
          // caller can match the response to the audit log.
          proxyRes.headers[REQUEST_ID_HEADER] = state.requestId;
          // A provider must not pass its own response off as a gateway error.
          delete proxyRes.headers[EGRESS_ERROR_HEADER];
          state.outcome?.response(proxyRes.statusCode ?? 502);
        },
        error: (err, req, res) => {
          const state = this.inFlight.get(req);
          if (state) {
            delete state.key;
            state.outcome?.error(err);
          }
          if (!('writeHead' in res)) {
            res.destroy();
            return;
          }
          const fail = (status: number, code: EgressErrorCode, message: string) => {
            if (state) state.fail(status, code, message);
            else sendEgressError(res, status, code, message);
          };
          if (state?.timedOut) {
            this.logger.warn(
              `provider "${provider.name}" timed out after ${provider.timeoutMs} ms`,
            );
            fail(504, 'upstream_timeout', `provider "${provider.name}" timed out`);
            return;
          }
          if (isUpstreamBlocked(err)) {
            // The reason only ("resolved to a link-local address"), never the URL.
            this.logger.warn(`provider "${provider.name}" blocked: ${err.message}`);
            fail(
              502,
              'upstream_blocked',
              `provider "${provider.name}" upstream address is not allowed`,
            );
            return;
          }
          const code = (err as NodeJS.ErrnoException).code ?? err.message;
          this.logger.warn(`provider "${provider.name}" unreachable: ${code}`);
          fail(502, 'upstream_unreachable', `provider "${provider.name}" unreachable`);
        },
      },
    });
  }
}

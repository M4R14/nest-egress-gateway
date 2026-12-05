import type { IncomingMessage, ServerResponse } from 'node:http';
import { Inject, Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import {
  createProxyMiddleware,
  debugProxyErrorsPlugin,
  proxyEventsPlugin,
  type RequestHandler,
} from 'http-proxy-middleware';
import { CALLER_AUTH, type Caller, type CallerAuth } from '../auth/caller-auth';
import { KEY_PROVIDER, type KeyProvider } from '../keys/key-provider';
import { matchesAnyPath } from '../registry/path-pattern';
import type { ProviderConfig, Registry } from '../registry/provider-config';
import { REGISTRY } from '../registry/registry.token';
import { sendEgressError } from './egress-error';
import { splitPath } from './split-path';

type Req = IncomingMessage & { originalUrl?: string };

/**
 * Incoming headers that are never forwarded: they carry the caller's
 * credentials for the gateway (or for something else), not for the provider.
 */
const STRIPPED_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-egress-token'];

/**
 * Forwards /:provider/* to that provider's fixed upstream and adds the
 * provider's key. The upstream never comes from the request.
 *
 * Checks run in this order: caller token (401), path shape (400/404),
 * provider exists (404), caller allowed (403), path allowed (403), key (503).
 */
@Injectable()
export class EgressProxyMiddleware implements NestMiddleware {
  private readonly logger = new Logger(EgressProxyMiddleware.name);
  private readonly proxies = new Map<string, RequestHandler>();
  /** Keys resolved for in-flight requests, kept off the request object. */
  private readonly keys = new WeakMap<IncomingMessage, string>();
  /** Authenticated caller per request, kept for audit logging (T-054). Holds no token. */
  private readonly callers = new WeakMap<IncomingMessage, Caller>();
  private readonly timedOut = new WeakSet<IncomingMessage>();

  constructor(
    @Inject(REGISTRY) private readonly registry: Registry,
    @Inject(KEY_PROVIDER) private readonly keyProvider: KeyProvider,
    @Inject(CALLER_AUTH) private readonly callerAuth: CallerAuth,
  ) {
    for (const provider of registry.providers.values()) {
      this.proxies.set(provider.name, this.buildProxy(provider));
    }
  }

  async use(req: Req, res: ServerResponse): Promise<void> {
    // Before anything else, so a client without a token learns nothing,
    // not even which providers exist.
    const caller = this.callerAuth.authenticate(req.headers);
    if (!caller) {
      sendEgressError(res, 401, 'unauthenticated', 'missing or invalid gateway token', {
        'www-authenticate': 'Bearer',
      });
      return;
    }
    this.callers.set(req, caller);

    const split = splitPath(req.originalUrl ?? req.url ?? '/');
    if (!split.ok) {
      if (split.reason === 'dot_segment') {
        sendEgressError(res, 400, 'invalid_path', 'path must not contain dot segments');
      } else {
        sendEgressError(res, 404, 'unknown_provider', 'no provider in path');
      }
      return;
    }

    const provider = this.registry.providers.get(split.provider);
    const proxy = this.proxies.get(split.provider);
    if (!provider || !proxy) {
      sendEgressError(res, 404, 'unknown_provider', `unknown provider "${split.provider}"`);
      return;
    }

    if (!provider.allowedCallers.has(caller.name)) {
      sendEgressError(
        res,
        403,
        'caller_not_allowed',
        `caller "${caller.name}" may not use provider "${provider.name}"`,
      );
      return;
    }

    if (!matchesAnyPath(provider.allowedPaths, split.path)) {
      // The path is not echoed: it is caller input and may be long or odd.
      sendEgressError(
        res,
        403,
        'path_not_allowed',
        `path not allowed for provider "${provider.name}"`,
      );
      return;
    }

    try {
      this.keys.set(req, await this.keyProvider.getKey(provider.auth.key));
    } catch (err) {
      this.logger.error(
        `key for provider "${provider.name}" unavailable: ${(err as Error).message}`,
      );
      sendEgressError(
        res,
        503,
        'key_unavailable',
        `key for provider "${provider.name}" unavailable`,
      );
      return;
    }

    req.url = split.rest;
    await proxy(req, res);
  }

  private buildProxy(provider: ProviderConfig): RequestHandler {
    const { auth } = provider;
    return createProxyMiddleware<IncomingMessage, ServerResponse>({
      target: provider.upstream.toString(),
      changeOrigin: true,
      xfwd: false,
      // Keep event wiring, drop the default logger and error page: the
      // gateway writes its own errors and must not log full URLs.
      ejectPlugins: true,
      plugins: [debugProxyErrorsPlugin, proxyEventsPlugin],
      on: {
        proxyReq: (proxyReq, req) => {
          const key = this.keys.get(req);
          this.keys.delete(req);
          if (key === undefined) {
            proxyReq.destroy(new Error('key missing for request'));
            return;
          }
          // Remove first, then set: when the provider's own auth header is
          // Authorization, only the provider key may reach it.
          for (const name of STRIPPED_HEADERS) proxyReq.removeHeader(name);
          proxyReq.setHeader(auth.name, auth.prefix + key);
          proxyReq.setTimeout(provider.timeoutMs, () => {
            this.timedOut.add(req);
            proxyReq.destroy(new Error('upstream idle timeout'));
          });
        },
        error: (err, req, res) => {
          this.keys.delete(req);
          if (!('writeHead' in res)) {
            res.destroy();
            return;
          }
          if (this.timedOut.has(req)) {
            this.logger.warn(
              `provider "${provider.name}" timed out after ${provider.timeoutMs} ms`,
            );
            sendEgressError(res, 504, 'upstream_timeout', `provider "${provider.name}" timed out`);
            return;
          }
          const code = (err as NodeJS.ErrnoException).code ?? err.message;
          this.logger.warn(`provider "${provider.name}" unreachable: ${code}`);
          sendEgressError(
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

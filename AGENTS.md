# AGENTS.md

Instructions for coding agents (and humans) who continue work on this repository. Read this first, then README.md for user-facing behaviour and SECURITY.md for the threat model.

## What this project is

An egress credential gateway in NestJS. Backend services call third-party APIs through it and never hold the provider keys. The gateway authenticates the calling service, checks that caller and path against an allowlist, adds the provider's key, and forwards the request to a fixed upstream. Rotating a provider key touches one service instead of every caller.

Status: v0.1 is feature-complete and not yet released (see CHANGELOG.md, "Unreleased").

### Scope and anti-goals

These were decided when the project started. Do not drift from them without the maintainer agreeing:

- It is a small reverse proxy for backend service-to-service calls. It is not a general API gateway (no routing DSL, no plugin system, no dashboard) and not a forward/MITM proxy.
- Security mistakes count as failure even if the feature "works": no open proxy, no SSRF, no secrets in logs or responses.
- Installing and trying it must stay under 10 minutes (`docker compose up --build` plus one curl).
- It must stay explainable against existing tools; the README "Why not X?" section is the reference. Keep it honest when you change scope.

## Code layout

One NestJS feature module per responsibility. `proxy.service.ts` runs the request pipeline; read it top to bottom to see the order.

| Folder | Service | Responsibility |
|---|---|---|
| `src/registry/` | `registry.service.ts` | Load and validate the YAML registry at startup (class-validator DTOs in `registry.dto.ts`); find providers and callers. `path-pattern.ts` holds the allowedPaths grammar. |
| `src/auth/` | `caller-auth.service.ts` | Authenticate the caller. `CallerAuth` interface + `CALLER_AUTH` token is the seam for other schemes; `static-token-caller-auth.ts` is the v0.1 implementation. |
| `src/rate-limit/` | `rate-limit.service.ts` | Per-caller limit (rate-limiter-flexible, in memory). |
| `src/policy/` | `access-policy.service.ts` | `allowedCallers` and `allowedPaths` checks. |
| `src/keys/` | `key.service.ts` | Provider keys through the `KeyProvider` interface (`KEY_PROVIDER` token); `env-key-provider.ts` in v0.1. Verifies all keys at startup. |
| `src/upstream/` | `upstream.service.ts` | Per-provider agents with the SSRF guard (`upstream-agent.ts`, `ip-policy.ts`), circuit breakers (`circuit-breaker.ts`, opossum), forwarding via http-proxy-middleware. |
| `src/audit/` | `audit.service.ts` | Request id and one JSON audit line per request. |
| `src/shutdown/` | `shutdown.service.ts` | Draining on SIGTERM: health 503, refuse new requests, wait for in-flight ones, then let upstream tear down. |
| `src/proxy/` | `proxy.service.ts` | The pipeline. `egress-proxy.middleware.ts` is only an adapter; `split-path.ts` and `egress-error.ts` are pure helpers. |

Pipeline order (keep it; tests assert it): audit start (request id) -> shutting down? (503) -> authenticate (401) -> rate limit (429) -> split path (400/404) -> find provider (404) -> access policy (403) -> get key (503) -> forward through the breaker (503 circuit open, 502/504, or the provider's response unchanged) -> audit finish.

## Security rules (do not break)

1. The upstream comes only from the registry. Never build a target URL from request data.
2. Authenticate before anything that reveals configuration (provider names, paths).
3. Deny by default: every provider needs `allowedCallers` and `allowedPaths`; "/**" must be written out.
4. Never log, echo or return secrets: provider keys, caller tokens, header values, query strings or bodies. The secret-leak e2e test (`test/secret-leak.e2e-spec.ts`) must keep passing; add new error paths to it.
5. Keep resolved keys and callers off the request object (WeakMaps in the owning service).
6. Strip `authorization`, `proxy-authorization`, `cookie` and `x-egress-token` before forwarding; strip `x-egress-error` from provider responses.
7. The SSRF guard checks every resolved address at connect time. Link-local and cloud metadata addresses stay blocked even with `allowPrivateNetwork`.
8. No retries of provider calls (payments must not run twice).
9. Compare token hashes in constant time with no early exit.
10. Prefer a well-known library over hand-written parsing or crypto. When you must hand-write a parser, add property-based tests (fast-check), as for `split-path` and `path-pattern`.

## Commands

```bash
npm ci
npm run lint         # ESLint 10 + Prettier
npm test             # unit and property tests (src/**/*.spec.ts)
npm run test:e2e     # e2e against the mock provider (test/*.e2e-spec.ts), includes a SIGTERM process test
npm run build
npm run mock         # mock provider on :4010
npm run token:new    # new caller token and its SHA-256
docker compose up --build   # demo: gateway + mock on :4100, token egt_demo_not_secret
```

Before every commit all five must pass: `npx tsc --noEmit -p tsconfig.json`, `npm run lint`, `npm test`, `npm run test:e2e`, `npm run build`. CI (`.github/workflows/ci.yml`) runs the same plus `docker build`.

## Conventions

- NestJS idioms: feature modules, injectable services, class-validator + class-transformer for config validation (not zod).
- Behaviour changes need tests in the same commit: unit tests for services and helpers, e2e for anything visible on the wire. When a test exercises a security rule, prove it can fail (break the code briefly and watch it go red).
- Gateway errors use `sendEgressError` with an `x-egress-error` code; add new codes to the README errors table in pipeline order.
- Comments explain why, briefly. ASCII only in code and docs (no em dashes or curly quotes). No emojis.
- Commit messages in the imperative mood. Update CHANGELOG.md "Unreleased" for user-visible changes.
- GitHub Actions are pinned to full commit SHAs with the tag in a comment. When you change a pin, check the SHA against the tag (`git ls-remote https://github.com/<owner>/<repo> 'refs/tags/<tag>^{}'`).
- Dependabot: merge only after CI passes and the release notes show no breaking change that affects this code. Majors of `@nestjs/*`, `typescript` and `@types/node` are ignored on purpose (planned migrations; `@types/node` follows the Node 24 runtime). Close broken PRs with the reason in a comment.

## Decisions already made

- Static caller tokens (SHA-256 in config) accepted from `Authorization: Bearer` or `x-egress-token`; up to 5 hashes per caller for rotation overlap.
- Keys from env in v0.1, behind `KeyProvider` so stores can be added without touching the proxy.
- Circuit breaker counts network errors, timeouts and 5xx, not 4xx. A provider 401 after a key change therefore does not open the breaker.
- The audit log never records the query string. If that is ever needed, the agreed design is: log parameter names only, plus a per-provider allowlist of parameters whose values may be logged.
- Rate limits are per instance (memory); a shared store is future work.
- Outbound TLS uses Node 24's OpenSSL 3.5, which negotiates hybrid post-quantum key exchange (X25519MLKEM768) with providers that support it. Callers must reach the gateway through TLS terminated in front of it.

## Roadmap (not in v0.1)

- Provider key hot reload without restart: a file-based `KeyProvider` that watches a mounted secret, and a secrets-manager adapter with a TTL cache that refreshes after a provider 401.
- Short-lived caller credentials, in this order: `expiresAt` per caller token; then either gateway-issued short-lived JWTs (HMAC) or platform identity (Kubernetes service account tokens, cloud IAM).
- Per-provider `requirePostQuantumTls` (refuse instead of falling back to classical key exchange).
- Alerts from the audit log (new path per caller, volume spikes); optional human approval and budgets for AI-agent callers.
- Request signing (HMAC, OAuth refresh) for providers that need it.
- Upgrades that need deliberate work: http-proxy-middleware 4 (ESM-only; the Jest/ts-jest setup must load ESM first; it drops the unmaintained http-proxy and its util._extend deprecation warning), NestJS 12, TypeScript 7.

## Known limits

See SECURITY.md. In short: anyone with host or env access can read keys; the gateway does not inspect response bodies; a caller within its rate limit can still trip a provider's breaker with failing requests; keep-alive reuse may cause a rare 502 with providers that drop idle connections.

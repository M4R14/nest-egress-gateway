# AGENTS.md

Instructions for coding agents (and humans) who continue work on this repository. Read this first, then README.md for user-facing behaviour and SECURITY.md for the threat model.

## What this project is

A tool-call gateway for AI agents and backend services, in NestJS. Agents (server-side apps built with the Vercel AI SDK, OpenAI Agents SDK, LangChain and similar) and backend services call third-party HTTP APIs through it and never hold the provider keys. The gateway authenticates the caller, checks caller, path and HTTP method against an allowlist, adds the provider's key, and forwards the request to a fixed upstream. Rotating a provider key touches one place instead of every caller.

Target group: teams that build server-side AI agents. Most agent gateways guard the model side (LLM providers, MCP); this project guards the tool side, the arbitrary HTTP APIs an agent's tools call (Stripe, GitHub, Slack, SMS, internal services). Backend service-to-service use stays an equally valid second use.

Status: v0.1.0 released 2026-12-05 (see CHANGELOG.md); work continues on v0.2.

### Scope and anti-goals

These were decided when the project started. Do not drift from them without the maintainer agreeing:

- It is a small reverse proxy for the HTTP calls that agent tools and backend services make. It is not a general API gateway (no routing DSL, no plugin system, no dashboard) and not a forward/MITM proxy.
- Security mistakes count as failure even if the feature "works": no open proxy, no SSRF, no secrets in logs or responses.
- Installing and trying it must stay under 10 minutes (`docker compose up --build` plus one curl).
- It must stay explainable against existing tools; the README "Why not X?" section is the reference. Keep it honest when you change scope.

## Code layout

One NestJS feature module per responsibility. `proxy.service.ts` runs the request pipeline; read it top to bottom to see the order.

| Folder | Service | Responsibility |
|---|---|---|
| `src/registry/` | `registry.service.ts` | Load and validate the YAML registry at startup (class-validator DTOs in `registry.dto.ts`; `allowedPaths` entries are checked one by one in `load-registry.ts` because they may be strings or `{ path, methods }` objects); find providers and callers. `path-pattern.ts` holds the allowedPaths grammar. |
| `src/auth/` | `caller-auth.service.ts` | Authenticate the caller. `CallerAuth` interface + `CALLER_AUTH` token is the seam for other schemes; `static-token-caller-auth.ts` is the v0.1 implementation; it reads the token from the headers in `gateway.callerTokenHeaders` (`presentedToken`). |
| `src/rate-limit/` | `rate-limit.service.ts` | Per-caller limit (rate-limiter-flexible, in memory). |
| `src/policy/` | `access-policy.service.ts` | `allowedCallers` and `allowedPaths` checks (path patterns, then optional methods). |
| `src/keys/` | `key.service.ts` | Provider keys through the `KeyProvider` interface (`KEY_PROVIDER` token); `env-key-provider.ts` in v0.1. Verifies all keys at startup. |
| `src/upstream/` | `upstream.service.ts` | Per-provider agents with the SSRF guard (`upstream-agent.ts`, `ip-policy.ts`), circuit breakers (`circuit-breaker.ts`, opossum), forwarding via http-proxy-middleware. |
| `src/audit/` | `audit.service.ts` | Request id and one JSON audit line per request. |
| `src/shutdown/` | `shutdown.service.ts` | Draining on SIGTERM: health 503, refuse new requests, wait for in-flight ones, then let upstream tear down. |
| `src/proxy/` | `proxy.service.ts` | The pipeline. `egress-proxy.middleware.ts` is only an adapter; `split-path.ts` and `egress-error.ts` are pure helpers. |

Pipeline order (keep it; tests assert it): audit start (request id) -> shutting down? (503) -> authenticate (401) -> rate limit (429) -> split path (400/404) -> find provider (404) -> access policy (403: caller, then path, then method) -> get key (503) -> forward through the breaker (503 circuit open, 502/504, or the provider's response unchanged) -> audit finish.

## Security rules (do not break)

1. The upstream comes only from the registry. Never build a target URL from request data.
2. Authenticate before anything that reveals configuration (provider names, paths).
3. Deny by default: every provider needs `allowedCallers` and `allowedPaths`; "/**" must be written out. A rule with `methods` allows only those methods (GET also covers HEAD); a plain string pattern allows any method, which stays for backward compatibility. Methods are compared exactly, never case-folded.
4. Never log, echo or return secrets: provider keys, caller tokens, header values, query strings or bodies. The secret-leak e2e test (`test/secret-leak.e2e-spec.ts`) must keep passing; add new error paths to it.
5. Keep resolved keys and callers off the request object (WeakMaps in the owning service).
6. Strip `authorization`, `proxy-authorization`, `cookie`, `x-egress-token` and every header in `gateway.callerTokenHeaders` before forwarding, then set the provider's auth header (so a provider that also uses `x-api-key` gets its own key); strip `x-egress-error` from provider responses.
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
- Releases: pushing a `v*` tag runs `.github/workflows/release.yml`, which builds and publishes the multi-arch image to GHCR with a provenance attestation. Never push images by hand.
- GitHub Actions are pinned to full commit SHAs with the tag in a comment. When you change a pin, check the SHA against the tag (`git ls-remote https://github.com/<owner>/<repo> 'refs/tags/<tag>^{}'`).
- Dependabot: merge only after CI passes and the release notes show no breaking change that affects this code. Majors of `@nestjs/*`, `typescript` and `@types/node` are ignored on purpose (planned migrations; `@types/node` follows the Node 24 runtime). Close broken PRs with the reason in a comment.

## Decisions already made

- Fit: this project suits tools whose code the team writes (the base URL is set in code). Agents that write raw HTTP calls to standard API URLs and must not know about a proxy are better served by transparent proxies (OneCLI, iron-proxy); the README says so.

- Static caller tokens (SHA-256 in config) accepted from `Authorization: Bearer` or `x-egress-token`; up to 5 hashes per caller for rotation overlap.
- Configurable token headers (2026-12): optional `gateway.callerTokenHeaders` (1 to 5 lower-case names, default `[authorization, x-egress-token]`) so SDKs that send their key in `x-api-key` can use a gateway token as that key. `authorization` keeps Bearer-only parsing, other headers carry the raw token. Different tokens in two listed headers give 401; empty values are absent. The list is passed from the registry to `StaticTokenCallerAuth` and `UpstreamService` (no globals), and every listed header is stripped. Forbidden: the framing headers (same list as provider `auth.name`), `cookie`, `proxy-authorization` and `x-request-id` (kept and logged, so a token there would leak). Setting the list replaces the default, so `authorization` stops working if it is left out.
- Local agents (2026-12): developers' agents on their own machines are a supported use if the gateway runs elsewhere with TLS, real keys are gone from the laptops and each developer or agent has its own caller (`docs/examples/local-agents.md`). A gateway on the same OS user's machine gives no protection.
- Keys from env in v0.1, behind `KeyProvider` so stores can be added without touching the proxy.
- Circuit breaker counts network errors, timeouts and 5xx, not 4xx. A provider 401 after a key change therefore does not open the breaker.
- The audit log never records the query string. If that is ever needed, the agreed design is: log parameter names only, plus a per-provider allowlist of parameters whose values may be logged.
- Rate limits are per instance (memory); a shared store is future work.
- Target group (2026-12): teams building server-side AI agents, with backend service-to-service use as a second equal use. The positioning is "guards the tool side"; do not turn it into an LLM or MCP gateway (the README "Why not X?" section says so).
- Method rules (2026-12): an `allowedPaths` entry is a string (any method) or `{ path, methods }`. Rules are not exclusive: a request passes if any matching entry allows it. `method_not_allowed` is a separate 403 code, returned only when some pattern matched the path, so `path_not_allowed` keeps meaning "no pattern matched". Neither message echoes the path or method. `methods` is required in the object form (a typo such as `method:` is an unknown-key error, not an open rule).
- Outbound TLS uses Node 24's OpenSSL 3.5, which negotiates hybrid post-quantum key exchange (X25519MLKEM768) with providers that support it. Callers must reach the gateway through TLS terminated in front of it.

## Roadmap (not in v0.1)

- v0.2 "safe for agents" (reordered 2026-12-05 by public demand evidence: default-deny with path/method rules, per-agent scope, approvals and rate limits were requested most; key rotation was not): per-agent quotas per provider and path; human approval for risky calls with an approval channel outside the SDK (webhook or CLI); a kill switch for a caller or provider; explicit deny rules where deny always wins over allow (today rules are additive, so a broad "/**" string entry overrides narrower method rules).
- v0.3 "convenient for agents": presets for common APIs, SDK helpers, provider key hot reload, filtering secrets out of provider responses.
- Later: caller hierarchies, where a child caller (for example a sub-agent) can never exceed its parent's scope.

Other items:

- Provider key hot reload without restart: a file-based `KeyProvider` that watches a mounted secret, and a secrets-manager adapter with a TTL cache that refreshes after a provider 401.
- Short-lived caller credentials, in this order: `expiresAt` per caller token; then either gateway-issued short-lived JWTs (HMAC) or platform identity (Kubernetes service account tokens, cloud IAM).
- Per-provider `requirePostQuantumTls` (refuse instead of falling back to classical key exchange).
- Alerts from the audit log (new path per caller, volume spikes); budgets for AI-agent callers (human approval is in v0.3 above).
- Request signing (HMAC, OAuth refresh) for providers that need it.
- Upgrades that need deliberate work: http-proxy-middleware 4 (ESM-only; the Jest/ts-jest setup must load ESM first; it drops the unmaintained http-proxy and its util._extend deprecation warning), NestJS 12, TypeScript 7.

## Known limits

See SECURITY.md. In short: anyone with host or env access can read keys; the gateway does not inspect response bodies; a caller within its rate limit can still trip a provider's breaker with failing requests; keep-alive reuse may cause a rare 502 with providers that drop idle connections.

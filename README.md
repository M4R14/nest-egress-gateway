# nest-egress-gateway

**Your agent's tools never hold the Stripe key.**

A tool-call gateway for AI agents and backend services, in NestJS. Agents and services call third-party APIs (Stripe, GitHub, Slack, SMS, internal services) through it and never hold the provider keys. The gateway gives each caller its own identity, limits it to the paths and HTTP methods you list, rate limits it, blocks SSRF and writes an audit log. Rotating a key touches one place instead of every caller.

Status: v0.1.0 released (2026-12-05). Pre-1.0: the config format may still change between minor versions; see [CHANGELOG.md](CHANGELOG.md). See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

```
Agent or service --(gateway token)--> egress gateway --(provider key)--> https://api.provider.com
```

### Where it fits

Most agent gateways guard the model side. This one guards the tool side: the HTTP APIs an agent's tools call.

```
                        +--> LLM gateway ----------> OpenAI / Anthropic / ...    model calls
agent app (server-side) |
                        +--> this gateway ---------> Stripe / GitHub / Slack /   tool calls
                                                     SMS / internal APIs
```

Backend service-to-service calls use it the same way, with no agent involved. For a worked agent example see [docs/examples/vercel-ai-sdk.md](docs/examples/vercel-ai-sdk.md); for an LLM gateway in front of this one, see [docs/examples/llm-gateway.md](docs/examples/llm-gateway.md); for developers' local agents (Claude Code, Cursor, scripts) that use providers through a gateway hosted elsewhere, see [docs/examples/local-agents.md](docs/examples/local-agents.md).

## Quick start

```bash
docker compose up --build
curl -s -H 'Authorization: Bearer egt_demo_not_secret' localhost:4100/mock/v1/hello
```

The echo shows the `x-api-key` header the gateway added, and that the caller's `Authorization` header did not reach the provider. `egt_demo_not_secret` is the demo caller's token from `config/providers.example.yaml`; it is public, so never reuse it.

### Run the published image

Tagged releases are published to GHCR for linux/amd64 and linux/arm64. You need your own provider registry (start from `config/providers.example.yaml`); the image reads it from `/app/config/providers.yaml` and listens on port 4100.

```bash
docker run --rm -p 4100:4100 -e MOCK_API_KEY=... \
  -v "$PWD/config/providers.yaml:/app/config/providers.yaml:ro" \
  ghcr.io/m4r14/nest-egress-gateway:0.1.0
```

Check where the image came from (build provenance attestation, signed by this repository's release workflow):

```bash
gh attestation verify oci://ghcr.io/m4r14/nest-egress-gateway:0.1.0 --owner M4R14
```

## How it works

- Providers are listed in a YAML registry (`config/providers.example.yaml`). Each one has a fixed `upstream`; a request can never choose where it goes.
- Every caller authenticates with its own gateway token, and each provider lists which callers may use it (`allowedCallers`) and which paths, optionally limited to HTTP methods (`allowedPaths`). Anything not listed is refused: "read GitHub issues" and "create a charge" are different rules.
- A call to `/<provider>/<path>` goes to `<upstream>/<path>` with the same method, query and body, plus the provider's auth header. The caller's `Authorization`, `Proxy-Authorization`, `Cookie` and `x-egress-token` headers, and any other header listed in `gateway.callerTokenHeaders`, are removed first, so the gateway token never reaches a provider.
- Keys come from a `KeyProvider`. v0.1 reads environment variables; other stores can plug in behind the same interface.
- The gateway refuses to start if the registry is invalid or a key is missing, and names only the env var, never its value.
- Upstream addresses are checked when each connection is made, so neither the config nor DNS can point the gateway at internal services or cloud metadata ([upstream address guard](#upstream-address-guard-ssrf)).
- Each caller has a request budget (600 per 60 seconds unless configured), so one noisy caller cannot use up a provider for the others ([rate limit](#rate-limit)).
- A circuit breaker per provider stops sending calls to a provider that keeps failing ([circuit breaker](#circuit-breaker)). Nothing is ever retried.
- Every proxied request writes one JSON line to stdout ([audit log](#audit-log)) and carries an `x-request-id`.
- On SIGTERM or SIGINT the gateway drains: it lets running requests finish before it closes, so a rolling restart drops none ([graceful shutdown](#graceful-shutdown)).
- Responses from the provider pass through unchanged, including streams (SSE). Errors made by the gateway itself carry an `x-egress-error` header:

| Status | `x-egress-error` | Meaning |
|---|---|---|
| 503 | `shutting_down` | the gateway is shutting down and takes no new requests; retry on another instance (sent with `connection: close`) |
| 401 | `unauthenticated` | no gateway token, an unknown token, or two different tokens |
| 429 | `rate_limited` | the caller used up its request budget; a `Retry-After` header says how many seconds to wait |
| 400 | `invalid_path` | dot segments or encoded slashes in the path |
| 404 | `unknown_provider` | no such provider in the registry |
| 403 | `caller_not_allowed` | the caller is not in the provider's `allowedCallers` |
| 403 | `path_not_allowed` | the path matches none of the provider's `allowedPaths` |
| 403 | `method_not_allowed` | a pattern matches the path, but none of the matching entries allows the request's method |
| 503 | `key_unavailable` | the key could not be read |
| 503 | `upstream_circuit_open` | the provider's circuit breaker is open; the provider was not contacted |
| 502 | `upstream_blocked` | the upstream resolved to an address the guard blocks |
| 504 | `upstream_timeout` | the provider went quiet longer than `timeoutMs` (idle timeout) |
| 502 | `upstream_unreachable` | the provider could not be reached |

Rows are in the order the checks run; the last four come from the call to the provider. `shutting_down` comes first: once shutdown has started, every request is refused the same way, before the token is looked at, and it tells a caller nothing but that this instance is leaving. After that the token is checked first, so a client without a valid token cannot find out which providers exist. The rate limit comes right after it, before any path or provider check, so a refused request never reaches a provider or its circuit breaker. Every response, including these errors, carries an `x-request-id` header.

## Why not X?

Facts as of 2026-12, from each project's GitHub page. Check them before you decide.

- [OneCLI](https://github.com/onecli/onecli) (Apache-2.0, TypeScript): a vault and gateway for AI agents. It is a transparent HTTPS proxy. Access is set per vault, with no per-agent rules, and risky calls can wait for an approval step.
- [iron-proxy](https://github.com/paradigmxyz/iron-proxy) (Apache-2.0, Go): a MITM egress proxy for untrusted workloads such as CI, agents and sandboxes. It has a default-deny host allowlist, swaps proxy tokens for real secrets, keeps an upstream IP deny list and writes an audit trail.
- [Infisical Agent Vault](https://github.com/Infisical/agent-vault): an HTTP credential proxy for AI agents, used through `HTTPS_PROXY`. Its README now points users to Agent Vault inside the Infisical platform.
- [CyberArk Secretless Broker](https://github.com/cyberark/secretless-broker) (Apache-2.0, Go): an older broker that connects apps to databases and HTTP services without the app holding secrets.
- [LiteLLM](https://github.com/BerriAI/litellm): the same idea for LLM APIs only (virtual keys, budgets).
- Many agent gateways guard model and MCP traffic (as of 2026-12, for example [Bifrost](https://github.com/maximhq/bifrost), [Gardagent](https://github.com/bedfir/gardagent) and [Black Vault](https://github.com/venkat22022202/black-vault)): gateways for LLM providers and/or MCP traffic with per-agent keys and budgets. This project guards the HTTP tool calls, and the two combine well: model calls go to one, tool calls to the other. Some newer agent products also scope tool calls by method and path and add approvals, for example Alter ([Launch HN](https://news.ycombinator.com/item?id=50187367), 2026).
- General API gateways such as [Kong](https://github.com/Kong/kong) and [Apache APISIX](https://github.com/apache/apisix) can inject headers with plugins, but they are full gateways to run and configure.

This project is a small reverse proxy for the HTTP calls that agent tools and backend services make. You change a base URL; there is no MITM and no CA to install. Each caller has its own identity and its own allowlist of providers, paths and methods. Keys come from a pluggable key store (env in v0.1). The code is NestJS and TypeScript, so a backend team can read and change it.

Pick something else when:

- Your agents run untrusted code in sandboxes and must reach APIs through a transparent proxy (`HTTPS_PROXY`): use OneCLI or iron-proxy.
- Your agent writes raw HTTP calls to the standard API URLs itself (for example from skills or a bash tool) and must not know about a proxy: use a transparent proxy such as OneCLI or iron-proxy. This project fits tools whose code you write, where you set the base URL.
- You only need cost control for LLM calls: use LiteLLM.
- You already run Kong or APISIX: use a plugin there.

## Why not Vault or a secrets manager?

Keep using one: the gateway reads its keys from your secrets manager (env injection in v0.1, direct adapters planned). The difference is who holds the key at run time.

- A secrets manager hands the key to the caller. An agent tricked by prompt injection, a leaked log or a compromised service can then use or leak it, and it can call any endpoint the key allows.
- With the gateway the caller holds only its own gateway token. It can reach only the providers, paths and methods you list, within its rate limit, and every call is in the audit log.
- Provider-side restricted keys and OAuth scopes help, but they are often coarse. For example, the Gmail scope that lets an agent change labels also lets it send and delete mail; a path and method rule can allow one and refuse the others.
- Auth proxying is an old pattern, and this project does not claim otherwise. What it adds is a small, tested implementation for agent tools and backend services: per-caller identity, path and method allowlists, an SSRF guard, rate limits and an audit log, with no MITM.
- Prerequisite: callers must not also hold the provider keys, and their outbound traffic should be limited to the gateway by network policy. Otherwise a caller can go around it.

## Registry

```yaml
gateway:                      # optional
  callerTokenHeaders: [authorization, x-egress-token, x-api-key]   # where a caller may send its token; see Callers and tokens

defaults:                     # optional
  rateLimit: { points: 300, durationSeconds: 60 }   # default for every caller; see Rate limit

callers:
  notification-service:
    tokenSha256: "<64 lowercase hex chars>"
  assistant-service:
    tokenSha256: ["<old token hash>", "<new token hash>"]   # a list while the token is rotated; see Rotating keys and tokens
    rateLimit: { points: 60, durationSeconds: 60 }   # optional; overrides defaults.rateLimit

providers:
  sms:
    upstream: https://api.sms-provider.example/v1
    auth: { type: header, name: x-api-key, key: { env: SMS_API_KEY } }
    timeoutMs: 30000          # optional, default 30000
    allowPrivateNetwork: false   # optional, default false; see the address guard below
    circuitBreaker:           # optional; any field left out keeps its default
      volumeThreshold: 10
    allowedCallers: [notification-service]
    allowedPaths:             # a string allows any method; an object limits the methods
      - "/status/*"
      - { path: "/messages", methods: [GET, POST] }
  llm:
    upstream: https://api.llm.example
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: LLM_API_KEY } }
    allowedCallers: [assistant-service]
    allowedPaths: ["/**"]     # every path, written out on purpose
```

The gateway refuses to start, listing every problem, if `callers` is missing or empty, `gateway.callerTokenHeaders` is empty, longer than 5, has a repeated, upper-case or invalid header name, or names a header that cannot carry a token (see Callers and tokens), a `rateLimit` is out of range or has an unknown key, a hash is not 64 lowercase hex chars, a caller's hash list is empty or longer than 5, the same hash is listed twice (in one caller or in two), a provider has no `allowedCallers` or `allowedPaths`, names a caller that is not defined, has a pattern outside the grammar below, or lists an unknown, lower-case, empty or repeated method.

### Callers and tokens

Each calling service gets a static token. Create one with:

```bash
npm run token:new
# token:       egt_...   -> give to the calling service as a secret
# tokenSha256: 3f9a...   -> paste under callers.<name>.tokenSha256
```

The token is `egt_` plus 32 random bytes in base64url; the registry holds only its SHA-256, so the config file is not a secret. By default a caller sends the token in either of these headers (more can be allowed, see below):

- `Authorization: Bearer <token>`
- `x-egress-token: <token>`, for clients whose `Authorization` header is already taken, for example an SDK that puts its `apiKey` setting somewhere else

An `Authorization` header that is not `Bearer <token>` is ignored, so it can sit next to `x-egress-token`. If both headers carry a token and they differ, the request is refused.

Some SDKs send their key in another header. The Anthropic SDK, for example, sends `apiKey` as `x-api-key`, so a gateway token used as its key arrives there. List the headers a token may arrive in under `gateway.callerTokenHeaders`:

```yaml
gateway:
  callerTokenHeaders: [authorization, x-egress-token, x-api-key]
```

- Optional. Without it the gateway accepts `authorization` and `x-egress-token`, as before. Setting it replaces that default, so keep both names in the list if clients still use them.
- 1 to 5 names, lower case, no repeats. `authorization` is read as `Bearer <token>` (scheme in any case); every other listed header carries the raw token.
- The token is taken from every listed header that has one. If two carry different values, the request is refused (401). An empty value counts as absent.
- Every listed header is removed before the request goes to the provider, and then the provider's own auth header is set. A provider whose `auth.name` is also `x-api-key` therefore gets its own key, never the caller's token.
- The gateway refuses to start if a name would break framing or routing (`host`, `connection`, `content-length`, `transfer-encoding`, `te`, `trailer`, `upgrade`, `keep-alive`, `proxy-connection`), is `cookie`, `proxy-authorization` or `x-request-id`, or is not a valid header name.

For tokens on developers' own machines, see [docs/examples/local-agents.md](docs/examples/local-agents.md): run the gateway elsewhere, use TLS, remove the real keys from the laptops, and give each developer or agent its own caller.

`tokenSha256` is one hash string, or a list of 1 to 5 hashes. Every listed token is accepted and counts as the same caller (one name in the audit log, one rate limit budget). The list exists for rotation, so an old and a new token can work side by side: see [Rotating keys and tokens](#rotating-keys-and-tokens). A hash can belong to one caller only.

### allowedPaths

Patterns are matched against the path after the provider name, without the query string: for `/sms/status/42?x=1` that is `/status/42`.

- A pattern starts with `/`; segments are split on `/`.
- `*` matches exactly one non-empty segment: `/status/*` matches `/status/42` but not `/status`, `/status/` or `/status/42/x`.
- `**` matches zero or more segments and is only allowed as the last segment: `/files/**` matches `/files`, `/files/` and `/files/a/b`. `/**` matches every path, including `/`.
- Any other segment matches literally and case-sensitively. Literal segments may use letters, digits and `-._~!$&'()+,;=:@`.
- Rejected: empty segments (`//` or a trailing `/`), `.` and `..` segments, `?`, `#`, `%`, `\`, `*` inside a segment, and `/` on its own (use `/**`).

Paths are compared as received, still percent-encoded, so `/%6Dessages` does not match the literal `/messages`. Encoding can only turn an allow into a deny.

#### Methods

Each entry is either a pattern string, which allows any method (as before, so existing registries keep working), or an object that limits the methods:

```yaml
allowedPaths:
  - "/health"                                            # any method
  - { path: "/repos/*/issues", methods: [GET] }          # read only
  - { path: "/repos/*/issues/*/comments", methods: [POST] }
```

- `methods` is required in the object form, non-empty, without repeats, in upper case, from `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`. Write a plain string to allow every method.
- Allowing `GET` also allows `HEAD`, since a HEAD answer is a GET answer without a body. `HEAD` alone does not allow `GET`.
- A request passes when some entry's pattern matches the path and that entry has no `methods` or lists the request's method. Entries are not exclusive: the same pattern may appear with different method sets, and a request is allowed if any of them allows it. The same pattern with the same method set twice is an error.
- If a pattern matches but no matching entry allows the method, the answer is 403 `method_not_allowed`. If no pattern matches at all it stays 403 `path_not_allowed`. Neither message repeats the path or the method.
- Methods are compared exactly as received. A rule with `methods` never matches a lower-case or unusual method; a plain string entry does not look at the method at all.

### Rate limit

Each caller has a fixed-window budget: at most `points` requests per `durationSeconds`. The limit is set in `callers.<name>.rateLimit`, else `defaults.rateLimit`, else the built-in default of 600 requests per 60 seconds. Both fields are required when a `rateLimit` is written, and each is checked like the rest of the registry (unknown keys stop the gateway from starting).

| Field | Allowed |
|---|---|
| `points` | whole number, 1 to 1000000 |
| `durationSeconds` | whole number, 1 to 86400 |

- The check runs right after the token is accepted and before any path or provider check, keyed by the caller's name. A caller over its limit gets 429 `rate_limited` with a `Retry-After` header (whole seconds, at least 1); the provider and its circuit breaker never see the request, and the audit line records `egressError: "rate_limited"`.
- Requests with a missing or wrong token are refused earlier and do not use anyone's budget. `GET /healthz` is not limited.
- Every request that gets past authentication counts, including ones refused later for a bad path or an unknown provider, so a caller cannot probe without limit.
- Limits are per gateway instance: the counters are in memory. With N replicas the effective limit for a caller is up to N times higher, and a restart resets the counters. A shared store (for example Redis, through the same library) is the way to get one global limit; it is not part of v0.1.

### Upstream address guard (SSRF)

Each provider has its own connection agent whose DNS lookup checks every address the upstream host resolves to, on every new connection. If any address is blocked, the call fails with 502 `upstream_blocked`, and the log names the provider and the reason (for example `resolved to a link-local address`), never the URL. Checking at connect time, not once at startup, means DNS rebinding cannot swap in a blocked address later.

- By default only public (unicast) addresses are allowed.
- `allowPrivateNetwork: true` on a provider also allows private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), unique local (`fc00::/7`), loopback (`127.0.0.0/8`, `::1`) and carrier-grade NAT (`100.64.0.0/10`) addresses. Use it only for providers that really live on your network; the docker compose demo needs it because its mock runs on a private Docker network.
- Always blocked, even with `allowPrivateNetwork`: link-local (`169.254.0.0/16`, `fe80::/10`, which hold the cloud metadata services `169.254.169.254` and `169.254.170.2`), `fd00:ec2::254` (AWS IPv6 metadata), unspecified (`0.0.0.0/8`, `::`), multicast, broadcast, reserved and other special-purpose ranges such as NAT64 and 6to4.
- IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) get the IPv4 rules.
- Node does not look up IP literals, so an upstream written as an IP address is checked when the registry loads: a blocked one stops the gateway from starting.

### Circuit breaker

Each provider has its own breaker ([opossum](https://github.com/nodeshift/opossum)). It only observes calls: the provider's response, 5xx included, still reaches the caller unchanged, and no call is ever retried.

- Network errors, idle timeouts, blocked addresses and 5xx responses count as failures. 4xx responses count as successes, and a caller that disconnects before the provider answers does not count against the provider.
- Once at least `volumeThreshold` calls fall in the rolling window of `rollingCountTimeoutMs` and more than `errorThresholdPercentage` percent of them failed, the breaker opens. While it is open, calls get 503 `upstream_circuit_open` without contacting the provider.
- After `resetTimeoutMs` the breaker lets one trial call through: success closes it, failure opens it again.
- Opening, half-opening and closing are logged with the provider name.

| Field | Default | Allowed |
|---|---|---|
| `errorThresholdPercentage` | 50 | 1 to 99 (opens when the failure rate is above it) |
| `volumeThreshold` | 5 | 1 to 10000 |
| `rollingCountTimeoutMs` | 10000 | 1000 to 600000 |
| `resetTimeoutMs` | 30000 | 1000 to 3600000 |

Unknown keys under `circuitBreaker` stop the gateway from starting, like anywhere else in the registry.

### Graceful shutdown

Without it, a restart cuts every request that is running at that moment. On SIGTERM or SIGINT the gateway instead:

1. Starts draining at once: `GET /healthz` answers 503 `{ "status": "draining" }`, so a load balancer stops sending traffic here.
2. Optionally keeps serving for `EGRESS_SHUTDOWN_DELAY_MS`, with `/healthz` already saying draining, so the load balancer has time to deregister the instance.
3. Then refuses new proxied requests with 503 `shutting_down`, `connection: close` and the usual audit line (`caller` is `null`: the refusal comes before the token check).
4. Waits for the requests still running, streams included, for up to `EGRESS_SHUTDOWN_GRACE_MS`. Requests still running after that are cut, and their audit lines say `"aborted": true`.
5. Only then closes the upstream connections and circuit breakers, closes the HTTP server and exits.

| Variable | Default | Allowed | Meaning |
|---|---|---|---|
| `EGRESS_SHUTDOWN_DELAY_MS` | `0` | whole number, 0 to 600000 | time requests are still served while `/healthz` says draining |
| `EGRESS_SHUTDOWN_GRACE_MS` | `25000` | whole number, 0 to 600000 | how long to wait for running requests before cutting them |

- Behind a load balancer, set `EGRESS_SHUTDOWN_DELAY_MS=5000`, or a little more than its health check interval times its unhealthy threshold. With the default of 0 there is no delay: the balancer may still send a request in the moment before it notices, and gets a clean 503 it can retry elsewhere.
- The worst case is the delay plus the grace period. Keep it below the time your platform waits before it kills the process: Kubernetes `terminationGracePeriodSeconds` (30 s by default) or Docker's `stop_grace_period` (10 s by default; the compose file sets 30 s). With a 5 s delay, either set the grace period to 20000 or raise the platform's limit.
- A value that is not a whole number in range stops the gateway at startup, naming the variable.
- Nest ignores a second signal while it waits, so a second Ctrl-C does not hurry it up. SIGKILL does.
- `/healthz` stays 200 until the signal. It is not rate limited and not audited.

## Audit log

Every proxied request (everything except `GET /healthz`) writes one JSON line to stdout when its response finishes, or when the connection closes first:

```json
{"ts":"2026-12-05T10:00:00.000Z","requestId":"3b8f0c1e-6a52-4d4e-9f43-0f6c2c1d9a7e","caller":"notification-service","provider":"sms","method":"POST","path":"/sms/messages","status":200,"durationMs":184,"egressError":null,"aborted":false}
```

| Field | Meaning |
|---|---|
| `ts` | when the request arrived (ISO 8601) |
| `requestId` | the request id (below) |
| `caller` | the authenticated caller's name, or `null` before authentication succeeded |
| `provider` | the registry provider's name, or `null` when the path named no known provider |
| `method` | the HTTP method |
| `path` | the request path without the query string, cut to 512 characters |
| `status` | the status sent, or `null` when the client left before any response |
| `durationMs` | time from arrival to the end of the response |
| `egressError` | the `x-egress-error` code the gateway set, or `null` (a provider's own error is `null` here, with its status in `status`) |
| `aborted` | `true` when the response closed before it finished (client gone, or a stream cut) |

The line never holds tokens, keys, header values, query strings or bodies.

### Request id

A caller may send `x-request-id`. If it is 1 to 128 characters of `A-Z a-z 0-9 . _ -`, the gateway keeps it; otherwise (or when it is missing) the gateway makes a new UUID. The id goes to the provider as `x-request-id`, replacing whatever the caller sent, comes back on the response (gateway errors included, and in place of any `x-request-id` the provider returns), and is the `requestId` in the audit line.

## Rotating keys and tokens

### Provider key, planned (the provider allows two active keys)

1. Create the new key at the provider. The old one stays active.
2. Put the new key in the secret the gateway reads (the env var named in the registry).
3. Do a rolling restart of the gateway. Thanks to [graceful shutdown](#graceful-shutdown) it drops no requests: each old instance finishes what it is running, and instances on the old and the new key work side by side meanwhile.
4. When every instance runs with the new key, revoke the old key at the provider.

### Provider key, emergency (the old key is revoked at once)

Requests get the provider's own 401 until the gateway has the new key: it is passed through unchanged, without `x-egress-error`. A 401 is a 4xx, which the [circuit breaker](#circuit-breaker) counts as a success, so the breaker does not open and nothing needs resetting afterwards. Put the new key in the secret and restart the gateway; keys are read at startup. Reloading keys without a restart is planned for v0.2.

### Caller token

1. `npm run token:new` makes a new token and its hash.
2. Add the new hash next to the old one: `tokenSha256: ["<old hash>", "<new hash>"]`. Deploy the gateway; both tokens now work as the same caller.
3. Move the calling service to the new token.
4. When no instance of the service uses the old token, remove the old hash and deploy again. The old token now gets 401.

If a token has leaked, skip the overlap: remove its hash and deploy. Until the gateway restarts, the old token still works, and a hash listed in the registry stays valid for as long as it is listed.

## Code layout

One Nest module per responsibility, each with its own service under `src/`:

| Folder | Service | What it does |
|---|---|---|
| `registry/` | `registry.service.ts` | Loads and validates the YAML at startup; `findProvider(name)` and the callers |
| `auth/` | `caller-auth.service.ts` | `authenticate(headers)` through the `CallerAuth` seam (static tokens today, JWT later); the headers a token may arrive in come from `gateway.callerTokenHeaders` |
| `keys/` | `key.service.ts` | `getKey(provider)` through the `KeyProvider` seam (env today); checks all keys at startup |
| `rate-limit/` | `rate-limit.service.ts` | Per-caller request budget (`rate-limiter-flexible`, in memory): ok, or how long to wait |
| `policy/` | `access-policy.service.ts` | Caller, path and method allowlists: ok, `caller_not_allowed`, `path_not_allowed` or `method_not_allowed` |
| `upstream/` | `upstream.service.ts` | Per-provider agent (SSRF guard), circuit breaker and reverse proxy; closes them last on shutdown |
| `audit/` | `audit.service.ts` | Request id and the one JSON audit line per request |
| `shutdown/` | `shutdown.service.ts` | Draining on SIGTERM: counts running requests and waits for them before anything is torn down |
| `proxy/` | `proxy.service.ts` | The pipeline, in order; `egress-proxy.middleware.ts` is a thin adapter to it |

`AppModule.forRoot({ configPath, keyProvider?, auditLogger?, shutdown? })` only wires these together. `RegistryModule`, `KeysModule`, `AuditModule` and `ShutdownModule` are global because they carry those options.

## Development

Contributors and coding agents: read [AGENTS.md](AGENTS.md) first (layout, security rules, conventions, roadmap).

```bash
npm install
npm test            # unit tests
npm run test:e2e    # gateway against a mock provider
npm run lint
npm run token:new   # new caller token and its hash
```

## Security

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

### Security test matrix

Each protection and the test file that proves it. Unit and property tests are in `src/`, end-to-end tests in `test/`.

| Protection | Proven by |
|---|---|
| Token auth (missing, wrong, hash as token, conflicting headers) | `test/proxy.e2e-spec.ts` ("caller authentication"), `src/auth/static-token-caller-auth.spec.ts` |
| Enumeration: 401 before 404, so providers cannot be listed without a token | `test/proxy.e2e-spec.ts` ("checks the token before the provider") |
| Path and method allowlists, deny by default | `test/proxy.e2e-spec.ts` ("allowlists", "method rules"), `src/policy/access-policy.service.spec.ts`, `src/registry/path-pattern.spec.ts` |
| Caller credentials stripped before forwarding | `test/proxy.e2e-spec.ts` ("header stripping") |
| Forged `x-egress-error` from a provider removed | `test/proxy.e2e-spec.ts` ("strips an x-egress-error header") |
| SSRF guard: private, loopback, metadata and DNS-resolved addresses | `test/hardening.e2e-spec.ts` ("SSRF guard"), `src/upstream/ip-policy.spec.ts`, `src/upstream/upstream-agent.spec.ts` |
| Dot-segment and encoded traversal, including `..;` | `src/proxy/split-path.spec.ts`, `test/proxy.e2e-spec.ts` |
| No secret in any error path, log line or audit line | `test/secret-leak.e2e-spec.ts` |
| Rate limit | `test/rate-limit.e2e-spec.ts`, `src/rate-limit/rate-limit.service.spec.ts` |
| Circuit breaker | `test/hardening.e2e-spec.ts` ("circuit breaker"), `src/upstream/circuit-breaker.spec.ts` |
| Graceful shutdown on SIGTERM, tested on the built process | `test/shutdown-process.e2e-spec.ts`, `test/shutdown.e2e-spec.ts` |
| Parsers never throw and match as specified (fast-check) | `src/proxy/split-path.property.spec.ts`, `src/registry/path-pattern.property.spec.ts`, `src/policy/access-policy.property.spec.ts` |

Outbound TLS and post-quantum key exchange are covered by a one-time check, not a test: see [Transport security](#transport-security).

### Transport security

The gateway listens on plain HTTP. Caller tokens cross the network in cleartext unless TLS is terminated in front of it, so in production **you must put a TLS terminator in front of the gateway**: a load balancer, an ingress controller or a service mesh, ideally with mutual TLS so only your services can connect. Where the platform offers a choice of TLS policies, pick one that supports a hybrid post-quantum key exchange. Do not publish the gateway's port directly.

Traffic from the gateway to providers is TLS, using the OpenSSL bundled with Node. Node 24 ships OpenSSL 3.5, which offers the hybrid `X25519MLKEM768` key exchange by default. On 2026-12-05 the maintainer checked that a request from Node 24.13.1 (OpenSSL 3.5.5) to Cloudflare negotiated `kex=X25519MLKEM768`. If a provider does not support it, TLS falls back to classical `X25519`, which leaves recorded traffic open to harvest-now-decrypt-later attacks. A per-provider option to require post-quantum TLS is planned for v0.2. Caller tokens are stored as SHA-256 hashes of 256 random bits, which keeps a comfortable margin against quantum search.

## Roadmap

- v0.2 "safe for agents" (ordered by what users ask for most): per-agent quotas per provider and path; human approval for risky calls, with an approval channel outside the SDK (webhook or CLI); a kill switch for a caller or a provider; explicit deny rules, where a deny always wins over an allow, so a broad allow cannot open a sensitive endpoint.
- v0.3 "convenient for agents": presets for common APIs, SDK helpers, provider key hot reload, and filtering secrets out of provider responses.

Details and the smaller items are in [AGENTS.md](AGENTS.md).

## Not in v0.1

Retries, hot reload of keys and the registry without a restart (planned for v0.2), a shared (multi-replica) rate limit store, request signing (HMAC, OAuth refresh), secret-store adapters other than env, JWT caller auth (planned for v0.2 behind the same `CallerAuth` interface), a dashboard, forward-proxy/MITM mode.

## License

MIT

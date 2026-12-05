# nest-egress-gateway

An egress credential gateway in NestJS. Backend services call third-party APIs through it and never hold the provider keys: the gateway adds the key on the way out, so rotating a key touches one service instead of every caller.

Status: work in progress toward v0.1 (core proxy, caller auth, security hardening and audit logging done; release still to come). See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

```
Backend service --(gateway token)--> egress gateway --(provider key)--> https://api.provider.com
```

## Quick start

```bash
docker compose up --build
curl -s -H 'Authorization: Bearer egt_demo_not_secret' localhost:4100/mock/v1/hello
```

The echo shows the `x-api-key` header the gateway added, and that the caller's `Authorization` header did not reach the provider. `egt_demo_not_secret` is the demo caller's token from `config/providers.example.yaml`; it is public, so never reuse it.

## How it works

- Providers are listed in a YAML registry (`config/providers.example.yaml`). Each one has a fixed `upstream`; a request can never choose where it goes.
- Every caller authenticates with its own gateway token, and each provider lists which callers may use it (`allowedCallers`) and which paths (`allowedPaths`). Anything not listed is refused.
- A call to `/<provider>/<path>` goes to `<upstream>/<path>` with the same method, query and body, plus the provider's auth header. The caller's `Authorization`, `Proxy-Authorization`, `Cookie` and `x-egress-token` headers are removed first, so the gateway token never reaches a provider.
- Keys come from a `KeyProvider`. v0.1 reads environment variables; other stores can plug in behind the same interface.
- The gateway refuses to start if the registry is invalid or a key is missing, and names only the env var, never its value.
- Upstream addresses are checked when each connection is made, so neither the config nor DNS can point the gateway at internal services or cloud metadata ([upstream address guard](#upstream-address-guard-ssrf)).
- Each caller has a request budget (600 per 60 seconds unless configured), so one noisy caller cannot use up a provider for the others ([rate limit](#rate-limit)).
- A circuit breaker per provider stops sending calls to a provider that keeps failing ([circuit breaker](#circuit-breaker)). Nothing is ever retried.
- Every proxied request writes one JSON line to stdout ([audit log](#audit-log)) and carries an `x-request-id`.
- Responses from the provider pass through unchanged, including streams (SSE). Errors made by the gateway itself carry an `x-egress-error` header:

| Status | `x-egress-error` | Meaning |
|---|---|---|
| 401 | `unauthenticated` | no gateway token, an unknown token, or two different tokens |
| 429 | `rate_limited` | the caller used up its request budget; a `Retry-After` header says how many seconds to wait |
| 400 | `invalid_path` | dot segments or encoded slashes in the path |
| 404 | `unknown_provider` | no such provider in the registry |
| 403 | `caller_not_allowed` | the caller is not in the provider's `allowedCallers` |
| 403 | `path_not_allowed` | the path matches none of the provider's `allowedPaths` |
| 503 | `key_unavailable` | the key could not be read |
| 503 | `upstream_circuit_open` | the provider's circuit breaker is open; the provider was not contacted |
| 502 | `upstream_blocked` | the upstream resolved to an address the guard blocks |
| 504 | `upstream_timeout` | the provider went quiet longer than `timeoutMs` (idle timeout) |
| 502 | `upstream_unreachable` | the provider could not be reached |

Rows are in the order the checks run; the last four come from the call to the provider. The token is checked first, so a client without a valid token cannot find out which providers exist. The rate limit comes right after it, before any path or provider check, so a refused request never reaches a provider or its circuit breaker. Every response, including these errors, carries an `x-request-id` header.

## Why not X?

Facts as of 2026-12, from each project's GitHub page. Check them before you decide.

- [OneCLI](https://github.com/onecli/onecli) (Apache-2.0, TypeScript): a vault and gateway for AI agents. It is a transparent HTTPS proxy. Access is set per vault, with no per-agent rules, and risky calls can wait for an approval step.
- [iron-proxy](https://github.com/paradigmxyz/iron-proxy) (Apache-2.0, Go): a MITM egress proxy for untrusted workloads such as CI, agents and sandboxes. It has a default-deny host allowlist, swaps proxy tokens for real secrets, keeps an upstream IP deny list and writes an audit trail.
- [Infisical Agent Vault](https://github.com/Infisical/agent-vault): an HTTP credential proxy for AI agents, used through `HTTPS_PROXY`. Its README now points users to Agent Vault inside the Infisical platform.
- [CyberArk Secretless Broker](https://github.com/cyberark/secretless-broker) (Apache-2.0, Go): an older broker that connects apps to databases and HTTP services without the app holding secrets.
- [LiteLLM](https://github.com/BerriAI/litellm): the same idea for LLM APIs only (virtual keys, budgets).
- General API gateways such as [Kong](https://github.com/Kong/kong) and [Apache APISIX](https://github.com/apache/apisix) can inject headers with plugins, but they are full gateways to run and configure.

This project is a small reverse proxy for backend service-to-service calls. You change a base URL; there is no MITM and no CA to install. Each calling service has its own identity and its own allowlist of providers and paths. Keys come from a pluggable key store (env in v0.1). The code is NestJS and TypeScript, so a backend team can read and change it.

Pick something else when:

- Your callers are AI agents in sandboxes: use OneCLI or iron-proxy.
- You only need cost control for LLM calls: use LiteLLM.
- You already run Kong or APISIX: use a plugin there.

For an LLM gateway in front of this one, see [docs/examples/llm-gateway.md](docs/examples/llm-gateway.md).

## Registry

```yaml
defaults:                     # optional
  rateLimit: { points: 300, durationSeconds: 60 }   # default for every caller; see Rate limit

callers:
  notification-service:
    tokenSha256: "<64 lowercase hex chars>"
  assistant-service:
    tokenSha256: "<64 lowercase hex chars>"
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
    allowedPaths: ["/messages", "/status/*"]
  llm:
    upstream: https://api.llm.example
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: LLM_API_KEY } }
    allowedCallers: [assistant-service]
    allowedPaths: ["/**"]     # every path, written out on purpose
```

The gateway refuses to start, listing every problem, if `callers` is missing or empty, a `rateLimit` is out of range or has an unknown key, a hash is not 64 lowercase hex chars, two callers share a hash, a provider has no `allowedCallers` or `allowedPaths`, names a caller that is not defined, or has a pattern outside the grammar below.

### Callers and tokens

Each calling service gets one static token. Create one with:

```bash
npm run token:new
# token:       egt_...   -> give to the calling service as a secret
# tokenSha256: 3f9a...   -> paste under callers.<name>.tokenSha256
```

The token is `egt_` plus 32 random bytes in base64url; the registry holds only its SHA-256, so the config file is not a secret. A caller sends the token in either header:

- `Authorization: Bearer <token>`
- `x-egress-token: <token>`, for clients whose `Authorization` header is already taken, for example an SDK that puts its `apiKey` setting somewhere else

An `Authorization` header that is not `Bearer <token>` is ignored, so it can sit next to `x-egress-token`. If both headers carry a token and they differ, the request is refused. To rotate a token, add the new hash as a second caller, move the service over, then remove the old entry.

### allowedPaths

Patterns are matched against the path after the provider name, without the query string: for `/sms/status/42?x=1` that is `/status/42`.

- A pattern starts with `/`; segments are split on `/`.
- `*` matches exactly one non-empty segment: `/status/*` matches `/status/42` but not `/status`, `/status/` or `/status/42/x`.
- `**` matches zero or more segments and is only allowed as the last segment: `/files/**` matches `/files`, `/files/` and `/files/a/b`. `/**` matches every path, including `/`.
- Any other segment matches literally and case-sensitively. Literal segments may use letters, digits and `-._~!$&'()+,;=:@`.
- Rejected: empty segments (`//` or a trailing `/`), `.` and `..` segments, `?`, `#`, `%`, `\`, `*` inside a segment, and `/` on its own (use `/**`).

Paths are compared as received, still percent-encoded, so `/%6Dessages` does not match the literal `/messages`. Encoding can only turn an allow into a deny.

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

## Code layout

One Nest module per responsibility, each with its own service under `src/`:

| Folder | Service | What it does |
|---|---|---|
| `registry/` | `registry.service.ts` | Loads and validates the YAML at startup; `findProvider(name)` and the callers |
| `auth/` | `caller-auth.service.ts` | `authenticate(headers)` through the `CallerAuth` seam (static tokens today, JWT later) |
| `keys/` | `key.service.ts` | `getKey(provider)` through the `KeyProvider` seam (env today); checks all keys at startup |
| `rate-limit/` | `rate-limit.service.ts` | Per-caller request budget (`rate-limiter-flexible`, in memory): ok, or how long to wait |
| `policy/` | `access-policy.service.ts` | Caller and path allowlists: ok, `caller_not_allowed` or `path_not_allowed` |
| `upstream/` | `upstream.service.ts` | Per-provider agent (SSRF guard), circuit breaker and reverse proxy; closes them on shutdown |
| `audit/` | `audit.service.ts` | Request id and the one JSON audit line per request |
| `proxy/` | `proxy.service.ts` | The pipeline, in order; `egress-proxy.middleware.ts` is a thin adapter to it |

`AppModule.forRoot({ configPath, keyProvider?, auditLogger? })` only wires these together. `RegistryModule`, `KeysModule` and `AuditModule` are global because they carry those options.

## Development

```bash
npm install
npm test            # unit tests
npm run test:e2e    # gateway against a mock provider
npm run lint
npm run token:new   # new caller token and its hash
```

## Security

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

### Transport security

The gateway listens on plain HTTP. Caller tokens cross the network in cleartext unless TLS is terminated in front of it, so in production **you must put a TLS terminator in front of the gateway**: a load balancer, an ingress controller or a service mesh, ideally with mutual TLS so only your services can connect. Where the platform offers a choice of TLS policies, pick one that supports a hybrid post-quantum key exchange. Do not publish the gateway's port directly.

Traffic from the gateway to providers is TLS, using the OpenSSL bundled with Node. Node 24 ships OpenSSL 3.5, which offers the hybrid `X25519MLKEM768` key exchange by default. On 2026-12-05 the maintainer checked that a request from Node 24.13.1 (OpenSSL 3.5.5) to Cloudflare negotiated `kex=X25519MLKEM768`. If a provider does not support it, TLS falls back to classical `X25519`, which leaves recorded traffic open to harvest-now-decrypt-later attacks. A per-provider option to require post-quantum TLS is planned for v0.2. Caller tokens are stored as SHA-256 hashes of 256 random bits, which keeps a comfortable margin against quantum search.

## Not in v0.1

Retries, a shared (multi-replica) rate limit store, request signing (HMAC, OAuth refresh), secret-store adapters other than env, JWT caller auth (planned for v0.2 behind the same `CallerAuth` interface), a dashboard, forward-proxy/MITM mode.

## License

MIT

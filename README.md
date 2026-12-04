# nest-egress-gateway

An egress credential gateway in NestJS. Backend services call third-party APIs through it and never hold the provider keys: the gateway adds the key on the way out, so rotating a key touches one service instead of every caller.

Status: work in progress toward v0.1 (core proxy done; caller auth, security hardening and release still to come).

```
Backend service --(no provider key)--> egress gateway --(adds key)--> https://api.provider.com
```

## Quick start

```bash
docker compose up --build
curl -s localhost:4100/mock/v1/hello   # the echo shows the x-api-key header the gateway added
```

## How it works

- Providers are listed in a YAML registry (`config/providers.example.yaml`). Each one has a fixed `upstream`; a request can never choose where it goes.
- A call to `/<provider>/<path>` goes to `<upstream>/<path>` with the same method, query and body, plus the provider's auth header.
- Keys come from a `KeyProvider`. v0.1 reads environment variables; other stores can plug in behind the same interface.
- The gateway refuses to start if the registry is invalid or a key is missing, and names only the env var, never its value.
- Responses from the provider pass through unchanged, including streams (SSE). Errors made by the gateway itself carry an `x-egress-error` header:

| Status | `x-egress-error` | Meaning |
|---|---|---|
| 404 | `unknown_provider` | no such provider in the registry |
| 400 | `invalid_path` | dot segments or encoded slashes in the path |
| 503 | `key_unavailable` | the key could not be read |
| 504 | `upstream_timeout` | the provider went quiet longer than `timeoutMs` (idle timeout) |
| 502 | `upstream_unreachable` | the provider could not be reached |

## Registry

```yaml
providers:
  sms:
    upstream: https://api.sms-provider.example/v1
    auth: { type: header, name: x-api-key, key: { env: SMS_API_KEY } }
    timeoutMs: 30000          # optional, default 30000
  llm:
    upstream: https://api.llm.example
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: LLM_API_KEY } }
```

## Development

```bash
npm install
npm test            # unit tests
npm run test:e2e    # gateway against a mock provider
npm run lint
```

## Not in v0.1

Request signing (HMAC, OAuth refresh), secret-store adapters other than env, a dashboard, forward-proxy/MITM mode.

## License

MIT

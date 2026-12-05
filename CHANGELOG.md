# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Container image published to GHCR on release (multi-arch, provenance attestation).

## [0.1.0] - 2026-12-05

First release.

### Security

- Gateway error messages no longer echo caller input (the unknown provider name), and gateway errors carry `x-content-type-options: nosniff` (found by CodeQL before the release).

### Added

- Configurable caller token headers: optional `gateway.callerTokenHeaders` in the registry (1 to 5 unique lower-case header names, default `[authorization, x-egress-token]`, so nothing changes without it). It lets SDKs that send their key in `x-api-key`, such as Anthropic's, use a gateway token as their key. `authorization` is still read as `Bearer <token>`, any other listed header carries the raw token; different tokens in two listed headers, or an unknown one, give 401, and empty values count as absent. Every listed header is removed before forwarding, then the provider's own auth header is set. Names that break framing or routing (`host`, `connection`, `content-length`, `transfer-encoding`, ...), `cookie`, `proxy-authorization` and `x-request-id` are refused at startup.
- Example: local agents on developer machines (`docs/examples/local-agents.md`): picture, the four rules (gateway off the machine, TLS, no real keys on laptops, one caller per developer or agent), OpenAI and Anthropic registry entries and tool setup, and what to use for agents that call standard API URLs directly.
- README: "Why not Vault or a secrets manager?" section, a note on when a transparent proxy fits better, and a v0.2 roadmap reordered by the features users ask for most.
- Core proxy: a call to `/<provider>/<path>` goes to the provider's fixed upstream with the same method, query and body. Streams (SSE) pass through unchanged.
- YAML provider registry, validated at startup with every problem listed.
- Key provider interface with an environment-variable implementation. Keys are read at startup and never logged.
- Caller auth with one static token per calling service (SHA-256 only in the registry), per-provider `allowedCallers` and `allowedPaths`, and `npm run token:new`.
- Upstream address guard (SSRF): addresses are checked on every new connection; private networks are blocked unless a provider opts in, and link-local and cloud metadata addresses are always blocked.
- Per-provider circuit breaker. Nothing is retried.
- Audit log: one JSON line per proxied request on stdout, with no tokens, keys, headers, query strings or bodies.
- Request ids: `x-request-id` is kept or generated, forwarded to the provider and returned to the caller.
- Dockerfile, docker compose demo with a mock provider, SECURITY.md with the threat model, and an example for use behind an LLM gateway.
- GitHub Actions CI: lint, unit tests, e2e tests, build and a Docker build.
- Rate limit per caller (`rate-limiter-flexible`, in memory): `defaults.rateLimit` and per-caller `rateLimit` in the registry, with a built-in default of 600 requests per 60 seconds. Checked right after authentication; over the limit gets 429 `rate_limited` with `Retry-After`. Per gateway instance, so with several replicas the effective limit is higher.
- CI hardening: every GitHub Action pinned to a commit SHA, Dependabot for npm and GitHub Actions, a CodeQL workflow (skipped while the repository is private), and `persist-credentials: false` on checkout.
- Property-based tests (`fast-check`) for the path splitter and the allowedPaths matcher.
- Docs: transport security (TLS must be terminated in front of the gateway) and post-quantum notes in README and SECURITY.md.
- Several active token hashes per caller: `callers.<name>.tokenSha256` takes one hash or a list of up to 5, so an old and a new token work side by side while a token is rotated. A hash may not appear twice, within one caller or across callers. README section "Rotating keys and tokens" covers provider keys (planned and emergency) and caller tokens.
- HTTP method rules in `allowedPaths`: an entry is a pattern string (any method, as before) or `{ path, methods: [GET, ...] }` with methods from GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS (upper case, non-empty, unique). GET also allows HEAD. A request whose path matches a pattern but whose method no matching entry allows gets 403 `method_not_allowed`; `path_not_allowed` stays for paths that match no pattern. Duplicate detection now compares pattern plus method set, and its error message names the entry index (`allowedPaths[1]: same path and methods as allowedPaths[0]`).
- README repositioned as a tool-call gateway for AI agents and backend services: "Where it fits" diagram, a "Why not X?" line on agent gateways, a security test matrix that maps each protection to its test file, and a roadmap (v0.2 "safe for agents", v0.3 "convenient for agents").
- Example: a Vercel AI SDK tool that calls GitHub through the gateway (`docs/examples/vercel-ai-sdk.md`).
- Graceful shutdown: on SIGTERM or SIGINT `/healthz` answers 503 `draining` at once, new proxied requests get 503 `shutting_down` with `connection: close` after an optional `EGRESS_SHUTDOWN_DELAY_MS` (default 0), and running requests, streams included, finish for up to `EGRESS_SHUTDOWN_GRACE_MS` (default 25000) before they are cut and logged as aborted. Upstream agents and circuit breakers are now closed only after that, in `onApplicationShutdown`. Before, they were destroyed first, so a rolling restart cut every request in flight.

[Unreleased]: https://github.com/M4R14/nest-egress-gateway/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/M4R14/nest-egress-gateway/releases/tag/v0.1.0

# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

First release (v0.1) is not out yet.

### Added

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

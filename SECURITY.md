# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem.

- Once the repository is public, use GitHub private vulnerability reporting: the "Report a vulnerability" button under the repository's Security tab.
- Until then, contact the maintainer directly.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get an answer before any fix is published.

## Supported versions

No version has been released yet. Until v0.1 is out, only the latest commit on `main` gets fixes.

## Threat model

### Trust boundaries

- **Trusted:** the registry config file and the process environment (including the provider keys in it). Whoever can change them controls the gateway.
- **Authenticated, but possibly compromised:** callers. A caller holds a gateway token, and the gateway limits each one to the providers (`allowedCallers`) and paths (`allowedPaths`) the registry gives it. A stolen token can do exactly what that caller may do, and no more.
- **Untrusted:** provider responses. Status, headers and bodies are passed through to the caller unchanged; the gateway does not parse or clean them.

### What the gateway protects against

- **Key exposure to callers.** Provider keys are added on the way out and never sent back. The caller's own credentials (`Authorization`, `Proxy-Authorization`, `Cookie`, `x-egress-token`) are removed before forwarding. Keys and tokens are never logged, and the registry holds only SHA-256 hashes of caller tokens.
- **SSRF through the config or DNS.** Each provider's upstream is fixed in the registry; a request cannot choose where it goes. Every address an upstream resolves to is checked when each connection is made, so DNS rebinding cannot reach internal services. Private networks are blocked unless a provider opts in with `allowPrivateNetwork`, and link-local and cloud metadata addresses are blocked always. IP-literal upstreams are checked at startup.
- **Enumeration.** The token is checked before anything else, so a client without a valid token cannot learn which providers exist.
- **Path traversal.** Dot segments (`..`, `.`, `%2e%2e`, `..;x`), encoded slashes and backslashes are refused before the allowlist check, so a caller cannot step outside the base path in the config or around `allowedPaths`.

### What it does not protect against

- **Host or environment access.** Anyone who can read the gateway's environment, memory or host can read the provider keys. Protect the host and the secret store that fills the environment.
- **Response contents.** The gateway does not inspect response bodies. A malicious or compromised provider can send the caller anything. The gateway strips any `x-egress-error` header a provider sends, so only the gateway's own errors carry it.
- **Token theft and rotation.** Caller tokens are static in v0.1, with no expiry. Rotate one by adding a new caller entry and removing the old one. JWT caller auth is planned for v0.2.
- **Abuse by an allowed caller.** There is no rate limiting or quota per caller in v0.1. A caller can use its providers as much as the providers allow, and can make a provider's circuit breaker open by sending requests that fail.

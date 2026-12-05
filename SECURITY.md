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
- **Authenticated, but possibly compromised:** callers. A caller holds a gateway token, and the gateway limits each one to the providers (`allowedCallers`) and paths, optionally limited to HTTP methods (`allowedPaths`), the registry gives it. A stolen token can do exactly what that caller may do, and no more.
- **Untrusted:** provider responses. Status, headers and bodies are passed through to the caller unchanged; the gateway does not parse or clean them.

### What the gateway protects against

- **Key exposure to callers.** Provider keys are added on the way out and never sent back. The caller's own credentials (`Authorization`, `Proxy-Authorization`, `Cookie`, `x-egress-token`, and any header listed in `gateway.callerTokenHeaders`) are removed before forwarding. Keys and tokens are never logged, and the registry holds only SHA-256 hashes of caller tokens.
- **SSRF through the config or DNS.** Each provider's upstream is fixed in the registry; a request cannot choose where it goes. Every address an upstream resolves to is checked when each connection is made, so DNS rebinding cannot reach internal services. Private networks are blocked unless a provider opts in with `allowPrivateNetwork`, and link-local and cloud metadata addresses are blocked always. IP-literal upstreams are checked at startup.
- **Enumeration.** The token is checked before anything about providers is looked up, so a client without a valid token cannot learn which providers exist. The one answer that comes earlier, 503 `shutting_down` while the gateway is shutting down, is the same for everyone and says nothing about providers or callers.
- **A flooding caller.** Each caller has its own request budget, checked right after authentication and before any provider is contacted, so a caller that is automated or compromised cannot starve the others or open a provider's circuit breaker by volume alone (limits are per gateway instance).
- **Path traversal.** Dot segments (`..`, `.`, `%2e%2e`, `..;x`), encoded slashes and backslashes are refused before the allowlist check, so a caller cannot step outside the base path in the config or around `allowedPaths`.

### What it does not protect against

- **Host or environment access.** Anyone who can read the gateway's environment, memory or host can read the provider keys. Protect the host and the secret store that fills the environment.
- **Response contents.** The gateway does not inspect response bodies. A malicious or compromised provider can send the caller anything. The gateway strips any `x-egress-error` header a provider sends, so only the gateway's own errors carry it.
- **Token theft and rotation.** Caller tokens are static in v0.1, with no expiry. A caller may list up to 5 token hashes, so a new token can be added next to the old one and the old hash removed once the service has moved. Until the old hash is removed and the gateway restarted, a stolen old token stays valid: remove it at once when a token leaks. The registry is read at startup, so a change needs a restart (a rolling restart drops no requests, see the README); hot reload is planned for v0.2, as is JWT caller auth. Provider keys are rotated the same way, by changing the secret and restarting; the README lists the planned and the emergency steps.
- **Abuse by an allowed caller, beyond its rate limit.** Each caller has a request budget (600 per 60 seconds by default, see the README), checked right after authentication, so one caller cannot flood a provider or trip its circuit breaker for the others. The counters are in memory and per gateway instance: with several replicas the effective limit is N times higher until a shared store is used. There is no quota on bytes, cost or concurrency, and a caller can still use up its own budget with requests that fail.
- **Cleartext transport.** The gateway itself speaks plain HTTP, so caller tokens are visible to anyone who can read the network between a caller and the gateway. TLS must be terminated in front of it in production (load balancer, ingress or service mesh), ideally mutual TLS. Choose a TLS policy there that supports a hybrid post-quantum key exchange where the platform offers one.
- **Post-quantum exposure of provider traffic.** Outbound TLS uses the OpenSSL bundled with Node. Node 24 ships OpenSSL 3.5, which offers the hybrid `X25519MLKEM768` key exchange by default; the maintainer verified on 2026-12-05 that a request from Node 24.13.1 (OpenSSL 3.5.5) to Cloudflare negotiated `kex=X25519MLKEM768`. A provider that does not support it gets classical `X25519`, so recorded traffic to it is open to harvest-now-decrypt-later attacks. A per-provider option to require post-quantum TLS is planned for v0.2. Caller tokens are stored as SHA-256 hashes over 256 random bits, which keeps a comfortable margin against quantum search.

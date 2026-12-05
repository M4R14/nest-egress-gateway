# Local agents on developer machines

Developers run AI agents on their own machines: Claude Code, Cursor, and scripts an agent writes for itself. Each one needs provider access (an LLM API, an MCP server, a SaaS API). If the provider key sits on the laptop, a prompt-injected agent can read it, use it on any endpoint and send it anywhere. Here the laptop holds only a gateway token that works for the calls you list, and the real keys stay on a server.

The setup snippets for each tool are illustrative: environment variable names and base URL handling differ between tools and versions, so check each tool's own docs before you rely on them. The gateway part (the registry) does not depend on the tool.

## The picture

```
developer machine                 team server or behind a VPN               providers
+-------------------+            +----------------------------+
| agent + tools     |  HTTPS     | nest-egress-gateway        |  HTTPS    https://api.openai.com
| holds only its    | ---------> | holds the real provider    | --------> https://api.anthropic.com
| own egt_ token    |  token     | keys; checks caller, path  |  real key https://...
+-------------------+            | and method; audit log      |
                                 +----------------------------+
```

## Hard rules

These are not tuning advice. If one is broken, the gateway no longer protects the keys.

1. **Run the gateway off the developer machine.** An agent runs as the developer's OS user, so it can read a local gateway's config, its environment (`/proc/<pid>/environ`) and `docker inspect`. A gateway on the same machine holds the keys exactly as exposed as before. Use a team server, or a host behind a VPN, that developers cannot log in to.
2. **Use TLS between the laptop and the gateway.** The gateway speaks plain HTTP and caller tokens cross the network in cleartext otherwise. Put a TLS terminator in front of it: a VPN that provides HTTPS (for example Tailscale with HTTPS certificates), or a load balancer. Do not publish the gateway's port directly.
3. **Remove the real keys from developer machines.** If `OPENAI_API_KEY=sk-...` or `ANTHROPIC_API_KEY=sk-ant-...` is still in a shell profile, an `.env` file or a password-manager CLI session the agent can reach, the agent can skip the gateway. Check dotfiles, `.env` files, shell history and tool config, and revoke any real key that was on a laptop.
4. **One caller, and one token, per developer or per agent.** The audit log names the caller on every line, so separate callers show who called what. One token can be revoked on its own, by removing its hash and restarting the gateway, without touching anyone else. A shared token gives you neither.

## Registry

One caller per developer, two providers. The `anthropic` provider's own auth header is `x-api-key`; `gateway.callerTokenHeaders` adds `x-api-key` as a place the caller's token may arrive, so an SDK that puts its `apiKey` there works.

```yaml
gateway:
  # Where a caller may send its token. "authorization" is read as
  # "Bearer <token>"; every other header carries the raw token.
  callerTokenHeaders: [authorization, x-egress-token, x-api-key]

defaults:
  rateLimit: { points: 300, durationSeconds: 60 }   # per caller, per gateway instance

callers:
  dev-1:
    tokenSha256: "<64 hex chars from npm run token:new>"
  dev-2:
    tokenSha256: "<64 hex chars from npm run token:new>"

providers:
  openai:
    upstream: https://api.openai.com
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: OPENAI_API_KEY } }
    timeoutMs: 120000          # idle timeout: long enough for a slow first token
    allowedCallers: [dev-1, dev-2]
    allowedPaths:
      - { path: "/v1/chat/completions", methods: [POST] }
      - { path: "/v1/models", methods: [GET] }

  anthropic:
    upstream: https://api.anthropic.com
    auth: { type: header, name: x-api-key, key: { env: ANTHROPIC_API_KEY } }
    timeoutMs: 120000
    allowedCallers: [dev-1, dev-2]
    allowedPaths:
      - { path: "/v1/messages", methods: [POST] }
      - { path: "/v1/messages/count_tokens", methods: [POST] }
      - { path: "/v1/models", methods: [GET] }
```

Create each token on a trusted machine with `npm run token:new`, give the `egt_...` value to its developer over a secure channel and paste only the hash into the registry. Streaming responses (SSE) pass through unchanged.

What `callerTokenHeaders` does:

- It is optional. Without it the gateway accepts `Authorization: Bearer` and `x-egress-token`, as before.
- Names are lower case, unique, at most 5. `host`, `connection`, `content-length`, `transfer-encoding` and the other framing headers, `cookie`, `proxy-authorization` and `x-request-id` are refused at startup.
- If two listed headers carry different tokens, the request gets 401. An empty value counts as absent.
- Every listed header is removed before the request goes to the provider, and then the provider's own auth header is set. A provider whose auth header is also `x-api-key` therefore receives the real key, never the caller's token.
- If you list only `x-api-key`, `Authorization: Bearer` stops working. Keep `authorization` in the list unless you want that.

## Setting up the tools

All of these use the same two values: the gateway's base URL for a provider (`https://gateway.example.ts.net/<provider>`) and the developer's own `egt_` token in place of the real key.

### OpenAI SDK and scripts

```bash
export OPENAI_BASE_URL=https://gateway.example.ts.net/openai/v1
export OPENAI_API_KEY=egt_...        # the gateway token, not an OpenAI key
```

The SDK sends the key as `Authorization: Bearer`, which the default config accepts. The base URL ends in `/v1` because the OpenAI SDKs add paths such as `/chat/completions` to it, and the registry above allows `/v1/chat/completions`.

### Anthropic SDK

```bash
export ANTHROPIC_BASE_URL=https://gateway.example.ts.net/anthropic
export ANTHROPIC_API_KEY=egt_...     # needs x-api-key in gateway.callerTokenHeaders
```

The SDK sends its API key in `x-api-key`, so the gateway must list that header, as in the registry above. As an alternative that works with the default config, pass the token as the SDK's bearer auth token (`ANTHROPIC_AUTH_TOKEN`, or the `authToken` / `auth_token` client option), which is sent as `Authorization: Bearer`. Do not set both to different values: that is a 401.

### Claude Code

Claude Code reads an Anthropic base URL and an auth token from environment variables. Confirm the exact names in Claude Code's documentation, since they can change; at the time of writing they are `ANTHROPIC_BASE_URL` plus `ANTHROPIC_AUTH_TOKEN` (bearer, works with the default config) or `ANTHROPIC_API_KEY` (`x-api-key`, needs the header listed).

```bash
export ANTHROPIC_BASE_URL=https://gateway.example.ts.net/anthropic
export ANTHROPIC_AUTH_TOKEN=egt_...  # check the variable name in Claude Code's docs
```

Claude Code may call endpoints beyond `/v1/messages`. A refused call shows up as 403 `path_not_allowed` or `method_not_allowed` with the code in the `x-egress-error` header; read the audit log, then add only the paths the tool needs.

### MCP servers

An MCP server that takes a base URL setting for its API can point at `https://gateway.example.ts.net/<provider>` and get the `egt_` token where it expects its API key. Add a provider and the paths it uses to the registry. A server that hard-codes the provider's URL cannot be redirected: see the next section.

## What does not work

The gateway is a reverse proxy: the caller must send its call to the gateway's URL. So it does not fit:

- **Agents that call the standard API URLs directly**, for example a script an agent writes with `curl https://api.stripe.com/...`. The call never reaches the gateway, and if the key is not on the machine it fails.
- **Ready-made CLIs that cannot change their base URL**, such as `gh`, `aws` or `stripe`.

For these, use a transparent proxy that sits in the network path and injects credentials there, for example [OneCLI](https://github.com/onecli/onecli) or [iron-proxy](https://github.com/paradigmxyz/iron-proxy). This gateway and a transparent proxy can run side by side: the gateway for the tools whose base URL you control, the proxy for the rest. See "Why not X?" in the README.

## Checklist

- The gateway runs on a host developers cannot log in to, behind TLS.
- Real provider keys are revoked or removed from every developer machine.
- Each developer and each agent has its own caller and token.
- Every provider lists only the paths and methods the tools use.
- Someone reads the audit log: it shows caller, provider, method, path and status for every call, and never tokens, headers, queries or bodies.

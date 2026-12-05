# Using it behind an LLM gateway

An OpenAI-compatible LLM gateway, for example [nest-llm-gateway](https://github.com/M4R14/nest-llm-gateway), can send its provider calls through this gateway with no code change. Only its config changes.

## Before

The LLM gateway holds the real OpenRouter key:

```yaml
providers:
  openrouter:
    type: openai-compatible
    baseUrl: https://openrouter.ai/api/v1
    apiKeyEnv: OPENROUTER_API_KEY   # the real key
```

## After

In the egress gateway registry, define the LLM gateway as a caller and OpenRouter as a provider:

```yaml
callers:
  llm-gateway:
    tokenSha256: "<output of npm run token:new>"

providers:
  openrouter:
    upstream: https://openrouter.ai/api/v1
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: OPENROUTER_API_KEY } }
    timeoutMs: 120000   # idle timeout, long enough for streamed completions
    allowedCallers: [llm-gateway]
    allowedPaths: ["/chat/completions", "/models", "/models/**"]
```

Run the egress gateway with the real `OPENROUTER_API_KEY` in its environment. In the LLM gateway, point the provider at the egress gateway and use the caller's egress token (`egt_...`) as the "key":

```yaml
providers:
  openrouter:
    type: openai-compatible
    baseUrl: http://egress-gateway:4100/openrouter
    apiKeyEnv: OPENROUTER_API_KEY   # now holds the egt_... token
```

## How it flows

```
client -> LLM gateway --(egt_ token)--> egress gateway --(real key)--> openrouter.ai/api/v1
```

- The OpenAI SDK sends `Authorization: Bearer <apiKey>`. Here that value is the egress token.
- The egress gateway checks the token, finds the caller `llm-gateway`, and checks the provider's `allowedCallers` and `allowedPaths`.
- It removes the caller's `Authorization` header and adds its own `Authorization: Bearer <real key>`. A call to `/openrouter/chat/completions` goes to `https://openrouter.ai/api/v1/chat/completions`.
- Streamed (SSE) responses pass through unchanged, so streaming completions work.

The real OpenRouter key now lives only in the egress gateway's environment. The LLM gateway holds a token that works only against this gateway, only for the listed paths, and can be rotated by changing the caller entry.

If the LLM gateway and the egress gateway run in the same Docker network, `egress-gateway` is the service name of the egress gateway. The OpenRouter upstream is public, so `allowPrivateNetwork` stays off.

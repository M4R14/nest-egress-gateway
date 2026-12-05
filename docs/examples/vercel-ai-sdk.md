# A Vercel AI SDK tool through the gateway

An agent built with the [Vercel AI SDK](https://ai-sdk.dev) (or the OpenAI Agents SDK, or LangChain) runs tools that call HTTP APIs. If a tool holds the API token, a prompt-injected agent can read it, use it on any endpoint and send it anywhere. Here the tool holds only a gateway token that works for a few GitHub calls.

The snippet is illustrative: check the `tool()` shape against the AI SDK version you use. The gateway part (the `fetch` call and the registry) does not depend on the SDK.

## The tool

```ts
import { tool } from 'ai';
import { z } from 'zod';

const EGRESS_URL = process.env.EGRESS_URL!; // for example http://egress-gateway:4100
const EGRESS_TOKEN = process.env.EGRESS_TOKEN!; // the gateway token; not a GitHub token

export const listIssues = tool({
  description: 'List open issues of a GitHub repository',
  parameters: z.object({ owner: z.string(), repo: z.string() }),
  execute: async ({ owner, repo }) => {
    const url = `${EGRESS_URL}/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${EGRESS_TOKEN}`,
        'User-Agent': 'support-agent', // GitHub rejects requests without one
        Accept: 'application/vnd.github+json',
      },
    });
    if (!res.ok) return { error: res.status, code: res.headers.get('x-egress-error') };
    return await res.json();
  },
});
```

There is no GitHub token in this process. `x-egress-error` tells the agent whether the gateway or GitHub said no (for example `method_not_allowed`).

## The registry

```yaml
callers:
  support-agent:
    tokenSha256: "<output of npm run token:new>"

providers:
  github:
    upstream: https://api.github.com
    auth: { type: header, name: Authorization, prefix: "Bearer ", key: { env: GITHUB_TOKEN } }
    allowedCallers: [support-agent]
    allowedPaths:
      - { path: "/repos/*/*/issues", methods: [GET] }
      - { path: "/repos/*/*/issues/*", methods: [GET] }
      - { path: "/repos/*/*/issues/*/comments", methods: [POST] }
```

Run the gateway with `GITHUB_TOKEN` in its environment, preferably a fine-grained token limited to the repositories and permissions the agent needs: the gateway limits what a caller may ask for, the token limits what GitHub will do at all.

## What a prompt-injected agent can and cannot do

- It cannot read the GitHub token. It never reaches the agent process, and the gateway never returns or logs it.
- It can read issues and post a comment on an issue, because those are the rules. It cannot reach other GitHub endpoints (repository contents, settings, secrets) or use other methods: a `POST` to `/issues`, or a `DELETE` anywhere, is refused with 403 before GitHub is contacted.
- It cannot reach other hosts through the gateway. The upstream is fixed in the registry, and a request cannot choose another one.
- Everything it does is in the audit log under the name `support-agent`, and it is rate limited. If the gateway token leaks, rotate it in the registry; the GitHub token is untouched.

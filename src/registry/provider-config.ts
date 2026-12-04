import { z } from 'zod';

/** Names that would collide with the gateway's own routes. */
const RESERVED_PROVIDER_NAMES = new Set(['healthz']);

/**
 * Headers the gateway must never let a config overwrite: they control
 * framing or routing of the outgoing request, so a typo here could break
 * or redirect every call.
 */
const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'keep-alive',
  'proxy-connection',
]);

const providerName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase letters, digits and dashes, max 63 chars')
  .refine((name) => !RESERVED_PROVIDER_NAMES.has(name), 'name is reserved by the gateway');

/** RFC 9110 token characters. */
const headerName = z
  .string()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'not a valid HTTP header name')
  .refine(
    (name) => !FORBIDDEN_AUTH_HEADERS.has(name.toLowerCase()),
    'header cannot be used for auth',
  );

const noLineBreaks = (value: string) => !/[\r\n]/.test(value);

const upstream = z.string().transform((value, ctx) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'not a valid URL' });
    return z.NEVER;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    ctx.addIssue({ code: 'custom', message: 'must be http or https' });
  }
  if (url.username || url.password) {
    ctx.addIssue({ code: 'custom', message: 'must not contain credentials' });
  }
  if (url.search || url.hash) {
    ctx.addIssue({ code: 'custom', message: 'must not contain a query or fragment' });
  }
  // "https://api.example.com/v2/" and ".../v2" mean the same base path.
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
});

/** Where a provider's key comes from. Only env in v0.1; other stores come later. */
const keyRef = z.strictObject({
  env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'env var names are UPPER_SNAKE_CASE'),
});

const headerAuth = z.strictObject({
  type: z.literal('header'),
  name: headerName,
  /** Text put before the key, for example "Bearer ". */
  prefix: z.string().refine(noLineBreaks, 'must not contain line breaks').default(''),
  key: keyRef,
});

const providerConfig = z.strictObject({
  upstream,
  auth: headerAuth,
  /** Idle timeout on the upstream socket, so long streams keep working. */
  timeoutMs: z.number().int().positive().max(300_000).default(30_000),
});

export const registryFileSchema = z.strictObject({
  providers: z
    // Names are checked below: as a record key schema, zod would hide the reason.
    .record(z.string(), providerConfig)
    .superRefine((providers, ctx) => {
      const names = Object.keys(providers);
      if (names.length === 0) {
        ctx.addIssue({ code: 'custom', message: 'at least one provider is required' });
      }
      for (const name of names) {
        const result = providerName.safeParse(name);
        for (const issue of result.error?.issues ?? []) {
          ctx.addIssue({ code: 'custom', message: `"${name}": ${issue.message}`, path: [name] });
        }
      }
    }),
});

export type KeyRef = z.infer<typeof keyRef>;
export type HeaderAuth = z.infer<typeof headerAuth>;

export interface ProviderConfig extends z.infer<typeof providerConfig> {
  name: string;
}

export type Registry = ReadonlyMap<string, ProviderConfig>;

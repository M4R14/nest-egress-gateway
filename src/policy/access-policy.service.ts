import { Injectable } from '@nestjs/common';
import type { Caller } from '../auth/caller-auth';
import type { ProviderConfig } from '../registry/provider-config';
import { matchesAnyPath } from '../registry/path-pattern';

export type AccessDecision =
  { ok: true } | { ok: false; code: 'caller_not_allowed' | 'path_not_allowed'; message: string };

/** Per-provider allowlists: which callers, and which paths. Deny by default. */
@Injectable()
export class AccessPolicyService {
  /** `path` is the provider-relative path without the query string. */
  check(caller: Caller, provider: ProviderConfig, path: string): AccessDecision {
    if (!provider.allowedCallers.has(caller.name)) {
      return {
        ok: false,
        code: 'caller_not_allowed',
        message: `caller "${caller.name}" may not use provider "${provider.name}"`,
      };
    }
    if (!matchesAnyPath(provider.allowedPaths, path)) {
      // The path is not echoed: it is caller input and may be long or odd.
      return {
        ok: false,
        code: 'path_not_allowed',
        message: `path not allowed for provider "${provider.name}"`,
      };
    }
    return { ok: true };
  }
}

import { Injectable } from '@nestjs/common';
import type { Caller } from '../auth/caller-auth';
import type { AllowedPath, ProviderConfig } from '../registry/provider-config';
import { matchPath } from '../registry/path-pattern';

export type AccessDecision =
  | { ok: true }
  | {
      ok: false;
      code: 'caller_not_allowed' | 'path_not_allowed' | 'method_not_allowed';
      message: string;
    };

/** Methods are compared exactly as received; a rule's methods are uppercase by validation. */
function allowsMethod(rule: AllowedPath, method: string): boolean {
  if (typeof rule === 'string') return true;
  // GET implies HEAD: a HEAD response is a GET response without a body.
  return rule.methods.some((m) => m === method || (m === 'GET' && method === 'HEAD'));
}

/** Per-provider allowlists: which callers, which paths, which methods. Deny by default. */
@Injectable()
export class AccessPolicyService {
  /** `path` is the provider-relative path without the query string. */
  check(caller: Caller, provider: ProviderConfig, path: string, method: string): AccessDecision {
    if (!provider.allowedCallers.has(caller.name)) {
      return {
        ok: false,
        code: 'caller_not_allowed',
        message: `caller "${caller.name}" may not use provider "${provider.name}"`,
      };
    }
    let pathMatched = false;
    for (const rule of provider.allowedPaths) {
      if (!matchPath(typeof rule === 'string' ? rule : rule.path, path)) continue;
      if (allowsMethod(rule, method)) return { ok: true };
      pathMatched = true;
    }
    // Neither message echoes the path or method: they are caller input and may be long or odd.
    if (pathMatched) {
      return {
        ok: false,
        code: 'method_not_allowed',
        message: `method not allowed for this path on provider "${provider.name}"`,
      };
    }
    return {
      ok: false,
      code: 'path_not_allowed',
      message: `path not allowed for provider "${provider.name}"`,
    };
  }
}

import type { KeyRef } from '../registry/provider-config';
import { type KeyProvider, KeyUnavailableError } from './key-provider';

/**
 * Reads keys from environment variables, for example injected at deploy
 * time from a secrets manager. Values are read per request, but a running
 * process only sees new values after a restart.
 */
export class EnvKeyProvider implements KeyProvider {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  verify(refs: readonly KeyRef[]): Promise<void> {
    const problems = refs
      .map((ref) => this.problemWith(ref))
      .filter((problem): problem is string => problem !== undefined);
    if (problems.length > 0) {
      // Names only: the values must never reach a log.
      return Promise.reject(new KeyUnavailableError(problems.join('; ')));
    }
    return Promise.resolve();
  }

  getKey(ref: KeyRef): Promise<string> {
    const problem = this.problemWith(ref);
    if (problem) return Promise.reject(new KeyUnavailableError(problem));
    return Promise.resolve(this.env[ref.env] as string);
  }

  private problemWith(ref: KeyRef): string | undefined {
    const value = this.env[ref.env];
    if (value === undefined || value.trim() === '') return `env ${ref.env} is not set`;
    if (/[\r\n]/.test(value)) return `env ${ref.env} contains a line break`;
    if (value !== value.trim()) return `env ${ref.env} has leading or trailing spaces`;
    return undefined;
  }
}

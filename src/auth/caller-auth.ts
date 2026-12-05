import type { IncomingHttpHeaders } from 'node:http';

export const CALLER_AUTH = Symbol('CALLER_AUTH');

/** A calling service, as identified by its credential. Holds no secrets. */
export interface Caller {
  name: string;
}

/**
 * Who is calling. The proxy only talks to this interface, so JWT auth can
 * replace static tokens later without touching the proxy.
 */
export interface CallerAuth {
  /** Returns the caller, or undefined when the credential is missing or invalid. */
  authenticate(headers: IncomingHttpHeaders): Caller | undefined;
}

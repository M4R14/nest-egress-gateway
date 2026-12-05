import type { ServerResponse } from 'node:http';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { SHUTDOWN_OPTIONS, type ShutdownOptions } from './shutdown.options';

/**
 * running   -> serving normally
 * draining  -> shutdown started: /healthz says "draining", requests are still served
 * refusing  -> new proxied requests are refused, in-flight ones finish
 */
type Phase = 'running' | 'draining' | 'refusing';

/**
 * Graceful shutdown. Nest runs onModuleDestroy first, then
 * beforeApplicationShutdown, then closes the HTTP server, then runs
 * onApplicationShutdown. The wait happens in onModuleDestroy, the earliest
 * hook, and UpstreamService tears its agents down in onApplicationShutdown,
 * so no upstream socket is cut while a request still uses it.
 */
@Injectable()
export class ShutdownService implements OnModuleDestroy {
  private readonly logger = new Logger('Shutdown');
  private phase: Phase = 'running';
  private readonly active = new Set<ServerResponse>();
  private onIdle?: () => void;
  private drained?: Promise<void>;

  constructor(@Inject(SHUTDOWN_OPTIONS) private readonly options: ShutdownOptions) {}

  /** True from the signal on; /healthz answers 503 then. */
  get draining(): boolean {
    return this.phase !== 'running';
  }

  /** True once new proxied requests must be refused. */
  get refusing(): boolean {
    return this.phase === 'refusing';
  }

  /** How many proxied requests are still running. */
  get inFlight(): number {
    return this.active.size;
  }

  /**
   * Counts a proxied request until its response is done or its connection
   * closes. Call it in the same tick as the `refusing` check, so no request
   * can slip in between the check and the count.
   */
  track(res: ServerResponse): void {
    this.active.add(res);
    res.once('close', () => {
      this.active.delete(res);
      if (this.active.size === 0) this.onIdle?.();
    });
  }

  onModuleDestroy(): Promise<void> {
    // Nest may call close() more than once; every caller waits for the same drain.
    this.drained ??= this.drain();
    return this.drained;
  }

  private async drain(): Promise<void> {
    const { delayMs, graceMs } = this.options;
    this.phase = 'draining';
    this.logger.log(`shutting down; /healthz now answers 503 draining`);
    if (delayMs > 0) {
      this.logger.log(`still serving requests for ${delayMs} ms so the load balancer can react`);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    this.phase = 'refusing';
    if (this.active.size === 0) return;

    this.logger.log(`waiting up to ${graceMs} ms for ${this.active.size} request(s) in flight`);
    if (await this.idleWithin(graceMs)) return;

    // Cut them here, not by destroying the agents, so each one is logged as aborted.
    const cut = [...this.active];
    this.logger.warn(`grace period over; cutting ${cut.length} request(s) still in flight`);
    for (const res of cut) res.destroy();
    // Let the close events (and so the audit lines) run before anything is torn down.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  /** Resolves true as soon as no request is in flight, false when the time is up. */
  private idleWithin(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.onIdle = undefined;
        resolve(false);
      }, ms);
      this.onIdle = () => {
        clearTimeout(timer);
        this.onIdle = undefined;
        resolve(true);
      };
      if (this.active.size === 0) this.onIdle();
    });
  }
}

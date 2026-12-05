import {
  ClientAbortedError,
  createCircuitBreaker,
  isBreakerOpen,
  type ProviderBreaker,
  UpstreamOutcome,
  UpstreamServerError,
} from './circuit-breaker';
import { DEFAULT_CIRCUIT_BREAKER } from '../registry/provider-config';

type Event = (outcome: UpstreamOutcome) => void;

const status =
  (code: number): Event =>
  (o) =>
    o.response(code);
const networkError: Event = (o) => o.error(new Error('ECONNREFUSED'));
const timeout: Event = (o) => o.error(new Error('upstream idle timeout'));
const aborted: Event = (o) => o.clientAborted();

/** Fires one call through the breaker, settled by `event`; returns how it ended. */
async function fire(breaker: ProviderBreaker, event: Event): Promise<unknown> {
  return breaker
    .fire(() => {
      const outcome = new UpstreamOutcome();
      event(outcome);
      return outcome.promise;
    })
    .then(
      () => 'ok',
      (err: unknown) => err,
    );
}

describe('circuit breaker', () => {
  const breakers: ProviderBreaker[] = [];
  const make = () => {
    const breaker = createCircuitBreaker({ ...DEFAULT_CIRCUIT_BREAKER, volumeThreshold: 3 });
    breakers.push(breaker);
    return breaker;
  };
  afterAll(() => breakers.forEach((b) => b.shutdown()));

  it.each([
    ['5xx', status(500)],
    ['503', status(503)],
    ['network errors', networkError],
    ['timeouts', timeout],
  ])('opens after repeated %s', async (_label, event) => {
    const breaker = make();
    await fire(breaker, event);
    await fire(breaker, event);
    expect(breaker.opened).toBe(false); // below volumeThreshold
    await fire(breaker, event);
    expect(breaker.opened).toBe(true);
  });

  it.each([
    ['2xx', status(200)],
    ['4xx', status(404)],
    ['429', status(429)],
    ['client aborts', aborted],
  ])('stays closed on %s', async (_label, event) => {
    const breaker = make();
    for (let i = 0; i < 10; i++) await fire(breaker, event);
    expect(breaker.closed).toBe(true);
  });

  it('opens only above the error threshold', async () => {
    const breaker = make();
    // 2 failures out of 4 is 50%, not above 50%.
    for (const event of [status(200), status(500), status(200), status(500)]) {
      await fire(breaker, event);
    }
    expect(breaker.closed).toBe(true);
    await fire(breaker, status(502));
    expect(breaker.opened).toBe(true);
  });

  it('rejects without calling the action while open', async () => {
    const breaker = make();
    for (let i = 0; i < 3; i++) await fire(breaker, status(500));
    const action = jest.fn(() => Promise.resolve());
    const err = await breaker.fire(action).catch((e: unknown) => e);
    expect(isBreakerOpen(err)).toBe(true);
    expect(action).not.toHaveBeenCalled();
  });

  it('passes 5xx and errors through to the caller of fire', async () => {
    const breaker = make();
    expect(await fire(breaker, status(500))).toBeInstanceOf(UpstreamServerError);
    expect(await fire(breaker, aborted)).toBeInstanceOf(ClientAbortedError);
    expect(isBreakerOpen(new Error('x'))).toBe(false);
  });
});

describe('UpstreamOutcome', () => {
  it('keeps the first event only', async () => {
    const outcome = new UpstreamOutcome();
    outcome.response(200);
    outcome.error(new Error('late'));
    outcome.clientAborted();
    await expect(outcome.promise).resolves.toBeUndefined();
  });

  it('never leaves an unhandled rejection when nobody reads it', async () => {
    const onUnhandled = jest.fn();
    process.on('unhandledRejection', onUnhandled);
    new UpstreamOutcome().clientAborted();
    new UpstreamOutcome().response(500);
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandled);
    expect(onUnhandled).not.toHaveBeenCalled();
  });
});

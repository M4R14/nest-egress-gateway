import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';
import { ShutdownService } from './shutdown.service';

/** The two things ShutdownService uses of a response: 'close' and destroy(). */
class FakeResponse extends EventEmitter {
  destroyed = false;
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  finish() {
    this.emit('close');
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(delayMs = 0, graceMs = 1000) {
  const service = new ShutdownService({ delayMs, graceMs });
  const track = () => {
    const res = new FakeResponse();
    service.track(res as unknown as ServerResponse);
    return res;
  };
  return { service, track };
}

describe('ShutdownService', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  it('is not draining or refusing before shutdown', () => {
    const { service } = setup();
    expect(service.draining).toBe(false);
    expect(service.refusing).toBe(false);
  });

  it('is done at once, and refuses from then on, when nothing is in flight', async () => {
    const { service } = setup();
    await service.onModuleDestroy();
    expect(service.draining).toBe(true);
    expect(service.refusing).toBe(true);
  });

  it('counts a request until its response closes', () => {
    const { service, track } = setup();
    const a = track();
    const b = track();
    expect(service.inFlight).toBe(2);
    a.finish();
    expect(service.inFlight).toBe(1);
    b.finish();
    expect(service.inFlight).toBe(0);
  });

  it('waits for in-flight requests and does not cut them', async () => {
    const { service, track } = setup(0, 5000);
    const res = track();
    let done = false;
    const closing = service.onModuleDestroy().then(() => (done = true));

    await sleep(30);
    expect(done).toBe(false);
    expect(service.draining).toBe(true);
    expect(service.refusing).toBe(true);

    res.finish();
    await closing;
    expect(res.destroyed).toBe(false);
  });

  it('serves during the delay and only then refuses', async () => {
    const { service } = setup(80, 1000);
    const closing = service.onModuleDestroy();

    expect(service.draining).toBe(true);
    expect(service.refusing).toBe(false);
    await sleep(30);
    expect(service.refusing).toBe(false);

    await closing;
    expect(service.refusing).toBe(true);
  });

  it('waits for a request that started during the delay', async () => {
    const { service, track } = setup(60, 5000);
    const closing = service.onModuleDestroy();
    await sleep(10);
    const late = track();
    let done = false;
    void closing.then(() => (done = true));

    await sleep(100);
    expect(done).toBe(false);
    late.finish();
    await closing;
  });

  it('cuts requests still running when the grace period is over', async () => {
    const { service, track } = setup(0, 60);
    const stuck = track();
    const started = Date.now();
    await service.onModuleDestroy();

    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(Date.now() - started).toBeLessThan(500);
    expect(stuck.destroyed).toBe(true);
    expect(service.inFlight).toBe(0);
  });

  it('shares one drain between repeated calls', async () => {
    const { service, track } = setup(0, 5000);
    const res = track();
    const first = service.onModuleDestroy();
    expect(service.onModuleDestroy()).toBe(first);
    res.finish();
    await first;
  });
});

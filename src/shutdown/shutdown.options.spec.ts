import { DEFAULT_SHUTDOWN_OPTIONS, shutdownOptionsFrom } from './shutdown.options';

describe('shutdownOptionsFrom', () => {
  it('defaults to no delay and a 25 s grace period', () => {
    expect(shutdownOptionsFrom({})).toEqual({ delayMs: 0, graceMs: 25_000 });
    expect(shutdownOptionsFrom({})).toEqual(DEFAULT_SHUTDOWN_OPTIONS);
  });

  it('reads both values from the environment', () => {
    expect(
      shutdownOptionsFrom({ EGRESS_SHUTDOWN_DELAY_MS: '5000', EGRESS_SHUTDOWN_GRACE_MS: '20000' }),
    ).toEqual({ delayMs: 5000, graceMs: 20_000 });
  });

  it('treats an empty variable as not set', () => {
    expect(
      shutdownOptionsFrom({ EGRESS_SHUTDOWN_DELAY_MS: '', EGRESS_SHUTDOWN_GRACE_MS: ' ' }),
    ).toEqual(DEFAULT_SHUTDOWN_OPTIONS);
  });

  it('accepts 0 and the largest value', () => {
    expect(
      shutdownOptionsFrom({ EGRESS_SHUTDOWN_DELAY_MS: '0', EGRESS_SHUTDOWN_GRACE_MS: '600000' }),
    ).toEqual({ delayMs: 0, graceMs: 600_000 });
  });

  it('lets explicit options win over the environment', () => {
    expect(
      shutdownOptionsFrom(
        { EGRESS_SHUTDOWN_DELAY_MS: '5000', EGRESS_SHUTDOWN_GRACE_MS: '20000' },
        { graceMs: 50 },
      ),
    ).toEqual({ delayMs: 5000, graceMs: 50 });
  });

  it.each(['-1', '1.5', '1e3', 'abc', '600001', '0x10', '5 s'])(
    'refuses %p for the grace period, naming the variable',
    (value) => {
      expect(() => shutdownOptionsFrom({ EGRESS_SHUTDOWN_GRACE_MS: value })).toThrow(
        /^EGRESS_SHUTDOWN_GRACE_MS must be a whole number of milliseconds from 0 to 600000$/,
      );
    },
  );

  it('refuses a bad delay', () => {
    expect(() => shutdownOptionsFrom({ EGRESS_SHUTDOWN_DELAY_MS: 'soon' })).toThrow(
      /EGRESS_SHUTDOWN_DELAY_MS must be a whole number/,
    );
  });

  it.each([-1, 1.5, Number.NaN, 600_001])('refuses the explicit option %p', (value) => {
    expect(() => shutdownOptionsFrom({}, { delayMs: value })).toThrow(/shutdown\.delayMs/);
  });
});

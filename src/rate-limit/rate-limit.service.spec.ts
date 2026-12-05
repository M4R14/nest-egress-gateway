import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { DEFAULT_RATE_LIMIT, type RateLimitSettings } from '../registry/provider-config';
import { RegistryService } from '../registry/registry.service';
import { RateLimitService } from './rate-limit.service';

const HASH = (n: number) => String(n).repeat(64).slice(0, 64);

/** A real RegistryService over parsed YAML, so the resolution rules are tested end to end. */
function serviceFor(body: string): RateLimitService {
  const yaml = `
${body}
providers:
  sms:
    upstream: https://api.sms.example.com
    auth: { type: header, name: x-api-key, key: { env: SMS_KEY } }
    allowedCallers: [billing]
    allowedPaths: ["/**"]
`;
  const configPath = join(mkdtempSync(join(tmpdir(), 'rate-limit-')), 'providers.yaml');
  writeFileSync(configPath, yaml);
  return new RateLimitService(new RegistryService({ configPath }));
}

const callers = (limits: Record<string, string> = {}) =>
  `callers:\n${['billing', 'reports']
    .map(
      (name, i) =>
        `  ${name}:\n    tokenSha256: "${HASH(i + 1)}"${limits[name] ? `\n    rateLimit: ${limits[name]}` : ''}`,
    )
    .join('\n')}`;

describe('RateLimitService', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  it('allows requests up to the limit and then refuses with whole seconds to wait', async () => {
    const service = serviceFor(`${callers({ billing: '{ points: 3, durationSeconds: 60 }' })}`);
    for (let i = 0; i < 3; i++) {
      expect(await service.consume({ name: 'billing' })).toEqual({ ok: true });
    }
    const refused = await service.consume({ name: 'billing' });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(Number.isInteger(refused.retryAfterSeconds)).toBe(true);
      expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it('counts each caller separately, even with the same settings', async () => {
    const service = serviceFor(
      callers({
        billing: '{ points: 1, durationSeconds: 60 }',
        reports: '{ points: 1, durationSeconds: 60 }',
      }),
    );
    expect(await service.consume({ name: 'billing' })).toEqual({ ok: true });
    expect((await service.consume({ name: 'billing' })).ok).toBe(false);
    expect(await service.consume({ name: 'reports' })).toEqual({ ok: true });
  });

  it('uses the file defaults for a caller without its own limit', async () => {
    const service = serviceFor(
      `defaults: { rateLimit: { points: 2, durationSeconds: 30 } }\n${callers({
        reports: '{ points: 5, durationSeconds: 30 }',
      })}`,
    );
    await service.consume({ name: 'billing' });
    await service.consume({ name: 'billing' });
    expect((await service.consume({ name: 'billing' })).ok).toBe(false);
    // The caller's own setting wins over the default.
    for (let i = 0; i < 5; i++) expect((await service.consume({ name: 'reports' })).ok).toBe(true);
    expect((await service.consume({ name: 'reports' })).ok).toBe(false);
  });

  it('falls back to the built-in default of 600 per 60 seconds', async () => {
    expect(DEFAULT_RATE_LIMIT).toEqual({
      points: 600,
      durationSeconds: 60,
    } satisfies RateLimitSettings);
    const service = serviceFor(callers());
    for (let i = 0; i < 600; i++) await service.consume({ name: 'billing' });
    const refused = await service.consume({ name: 'billing' });
    expect(refused.ok).toBe(false);
  });

  it('treats a caller that is not in the registry like one on the default limit', async () => {
    const service = serviceFor(
      `defaults: { rateLimit: { points: 1, durationSeconds: 60 } }\n${callers()}`,
    );
    expect(await service.consume({ name: 'stranger' })).toEqual({ ok: true });
    expect((await service.consume({ name: 'stranger' })).ok).toBe(false);
  });

  it('rethrows a failure that is not a rate limit instead of reporting 429', async () => {
    const service = serviceFor(callers());
    const boom = new Error('store down');
    jest
      .spyOn(
        service as unknown as { limiterFor: () => { consume: () => Promise<never> } } as never,
        'limiterFor' as never,
      )
      .mockReturnValue({ consume: () => Promise.reject(boom) } as never);
    await expect(service.consume({ name: 'billing' })).rejects.toBe(boom);
  });
});

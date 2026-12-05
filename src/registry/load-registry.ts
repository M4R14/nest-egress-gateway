import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidatorOptions } from 'class-validator';
import { load } from 'js-yaml';
import { blockedAddressReason } from '../upstream/ip-policy';
import { pathPatternProblem } from './path-pattern';
import {
  type CallerConfig,
  DEFAULT_RATE_LIMIT,
  type ProviderConfig,
  type RateLimitSettings,
  type Registry,
} from './provider-config';
import {
  CallerConfigDto,
  CircuitBreakerDto,
  PROVIDER_NAME_PATTERN,
  ProviderConfigDto,
  type RateLimitDto,
  RESERVED_PROVIDER_NAMES,
  RegistryFileDto,
} from './registry.dto';
import { flattenValidationErrors } from './validation-errors';

export class RegistryError extends Error {
  override name = 'RegistryError';
}

/** Unknown keys are errors: a typo in a security config must not pass silently. */
const VALIDATOR_OPTIONS: ValidatorOptions = {
  whitelist: true,
  forbidNonWhitelisted: true,
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function nameProblems(section: 'callers' | 'providers', name: string): string[] {
  const problems: string[] = [];
  if (!PROVIDER_NAME_PATTERN.test(name)) {
    problems.push(
      `${section}.${name}: "${name}": lowercase letters, digits and dashes, max 63 chars`,
    );
  }
  if (section === 'providers' && RESERVED_PROVIDER_NAMES.has(name)) {
    problems.push(`${section}.${name}: "${name}": name is reserved by the gateway`);
  }
  return problems;
}

/** Validates one map entry against its DTO. Returns undefined, with problems added, if invalid. */
function validateEntry<T extends object>(
  cls: new () => T,
  value: unknown,
  path: string,
  problems: string[],
): T | undefined {
  if (!isPlainObject(value)) {
    problems.push(`${path}: must be an object`);
    return undefined;
  }
  const dto = plainToInstance(cls, value, { exposeDefaultValues: true });
  const errors = flattenValidationErrors(validateSync(dto, VALIDATOR_OPTIONS), path);
  problems.push(...errors);
  return errors.length === 0 ? dto : undefined;
}

function toRateLimit(dto: RateLimitDto): RateLimitSettings {
  return { points: dto.points, durationSeconds: dto.durationSeconds };
}

function parseCallers(raw: Record<string, unknown>, problems: string[]): Map<string, CallerConfig> {
  const callers = new Map<string, CallerConfig>();
  const nameByHash = new Map<string, string>();
  for (const [name, value] of Object.entries(raw)) {
    problems.push(...nameProblems('callers', name));
    const dto = validateEntry(CallerConfigDto, value, `callers.${name}`, problems);
    if (!dto) continue;
    // Same hash means same token: the gateway could not tell the callers apart.
    // Checked for every hash, so an overlap also cannot hide in a second entry.
    let clash = false;
    dto.tokenSha256.forEach((hash, i) => {
      const other = nameByHash.get(hash);
      if (other === undefined) return;
      clash = true;
      const where = dto.tokenSha256.length > 1 ? `tokenSha256[${i}]` : 'tokenSha256';
      problems.push(`callers.${name}.${where}: same token hash as caller "${other}"`);
    });
    if (clash) continue;
    for (const hash of dto.tokenSha256) nameByHash.set(hash, name);
    callers.set(name, {
      name,
      tokenSha256: [...dto.tokenSha256],
      ...(dto.rateLimit && { rateLimit: toRateLimit(dto.rateLimit) }),
    });
  }
  return callers;
}

/** Checks that need more than one field: caller references and path grammar. */
function allowlistProblems(
  path: string,
  dto: ProviderConfigDto,
  callerNames: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  dto.allowedCallers.forEach((caller, i) => {
    if (!callerNames.has(caller)) {
      problems.push(`${path}.allowedCallers[${i}]: "${caller}" is not defined under callers`);
    }
  });
  dto.allowedPaths.forEach((pattern, i) => {
    const problem = pathPatternProblem(pattern);
    if (problem) problems.push(`${path}.allowedPaths[${i}]: "${pattern}": ${problem}`);
  });
  return problems;
}

/**
 * Node connects to an IP-literal upstream without calling `lookup`, so the
 * runtime guard never sees it: check it here instead, once, at startup.
 */
function upstreamAddressProblem(path: string, dto: ProviderConfigDto): string | undefined {
  // URL keeps IPv6 literals in brackets and normalises IPv4 forms like "2130706433".
  const host = new URL(dto.upstream).hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host) === 0) return undefined;
  const reason = blockedAddressReason(host, dto.allowPrivateNetwork);
  if (reason === undefined) return undefined;
  const fix =
    blockedAddressReason(host, true) === undefined
      ? 'set allowPrivateNetwork: true to allow it'
      : 'which is always blocked';
  return `${path}.upstream: ${host} is ${reason}; ${fix}`;
}

function toProviderConfig(name: string, dto: ProviderConfigDto): ProviderConfig {
  const upstream = new URL(dto.upstream);
  // "https://api.example.com/v2/" and ".../v2" mean the same base path.
  upstream.pathname = upstream.pathname.replace(/\/+$/, '');
  const breaker = dto.circuitBreaker ?? new CircuitBreakerDto();
  return {
    name,
    upstream,
    auth: {
      type: dto.auth.type,
      name: dto.auth.name,
      prefix: dto.auth.prefix,
      key: { env: dto.auth.key.env },
    },
    timeoutMs: dto.timeoutMs,
    allowedCallers: new Set(dto.allowedCallers),
    allowedPaths: [...dto.allowedPaths],
    allowPrivateNetwork: dto.allowPrivateNetwork,
    circuitBreaker: {
      errorThresholdPercentage: breaker.errorThresholdPercentage,
      volumeThreshold: breaker.volumeThreshold,
      rollingCountTimeoutMs: breaker.rollingCountTimeoutMs,
      resetTimeoutMs: breaker.resetTimeoutMs,
    },
  };
}

function parseProviders(
  raw: Record<string, unknown>,
  callerNames: ReadonlySet<string>,
  problems: string[],
): Map<string, ProviderConfig> {
  const providers = new Map<string, ProviderConfig>();
  for (const [name, value] of Object.entries(raw)) {
    problems.push(...nameProblems('providers', name));
    const path = `providers.${name}`;
    const dto = validateEntry(ProviderConfigDto, value, path, problems);
    if (!dto) continue;
    const errors = allowlistProblems(path, dto, callerNames);
    const addressProblem = upstreamAddressProblem(path, dto);
    if (addressProblem) errors.push(addressProblem);
    problems.push(...errors);
    if (errors.length === 0) providers.set(name, toProviderConfig(name, dto));
  }
  return providers;
}

/** Parses registry YAML text. Throws RegistryError with every problem listed. */
export function parseRegistry(yamlText: string, source = 'registry'): Registry {
  let raw: unknown;
  try {
    raw = load(yamlText);
  } catch (err) {
    throw new RegistryError(`${source}: invalid YAML: ${(err as Error).message}`);
  }

  const problems: string[] = [];
  let registry: Registry = {
    defaults: { rateLimit: { ...DEFAULT_RATE_LIMIT } },
    callers: new Map(),
    providers: new Map(),
  };
  let fileDto: RegistryFileDto | undefined;

  if (!isPlainObject(raw)) {
    problems.push('(root): must be an object');
  } else {
    fileDto = plainToInstance(RegistryFileDto, raw);
    problems.push(...flattenValidationErrors(validateSync(fileDto, VALIDATOR_OPTIONS)));
  }

  if (problems.length === 0) {
    // Safe: the file DTO check above proved both maps are non-empty objects.
    const file = raw as { callers: Record<string, unknown>; providers: Record<string, unknown> };
    // References are checked against every name written under callers, even
    // invalid ones, so one bad caller entry does not cascade into more errors.
    const callerNames = new Set(Object.keys(file.callers));
    const defaultLimit = fileDto?.defaults?.rateLimit;
    registry = {
      defaults: { rateLimit: defaultLimit ? toRateLimit(defaultLimit) : { ...DEFAULT_RATE_LIMIT } },
      callers: parseCallers(file.callers, problems),
      providers: parseProviders(file.providers, callerNames, problems),
    };
  }

  if (problems.length > 0) {
    throw new RegistryError(
      `${source}: invalid config\n${problems.map((p) => `  ${p}`).join('\n')}`,
    );
  }
  return registry;
}

export function loadRegistry(filePath: string): Registry {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new RegistryError(`cannot read ${filePath}: ${(err as Error).message}`);
  }
  return parseRegistry(text, filePath);
}

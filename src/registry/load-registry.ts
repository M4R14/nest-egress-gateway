import { readFileSync } from 'node:fs';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidatorOptions } from 'class-validator';
import { load } from 'js-yaml';
import type { ProviderConfig, Registry } from './provider-config';
import {
  PROVIDER_NAME_PATTERN,
  ProviderConfigDto,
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

function nameProblems(name: string): string[] {
  const problems: string[] = [];
  if (!PROVIDER_NAME_PATTERN.test(name)) {
    problems.push(
      `providers.${name}: "${name}": lowercase letters, digits and dashes, max 63 chars`,
    );
  }
  if (RESERVED_PROVIDER_NAMES.has(name)) {
    problems.push(`providers.${name}: "${name}": name is reserved by the gateway`);
  }
  return problems;
}

function toProviderConfig(name: string, dto: ProviderConfigDto): ProviderConfig {
  const upstream = new URL(dto.upstream);
  // "https://api.example.com/v2/" and ".../v2" mean the same base path.
  upstream.pathname = upstream.pathname.replace(/\/+$/, '');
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
  };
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
  const registry = new Map<string, ProviderConfig>();

  if (!isPlainObject(raw)) {
    problems.push('(root): must be an object');
  } else {
    const file = plainToInstance(RegistryFileDto, raw);
    problems.push(...flattenValidationErrors(validateSync(file, VALIDATOR_OPTIONS)));
  }

  if (problems.length === 0) {
    // Safe: the file DTO check above proved providers is a non-empty object.
    const providers = (raw as { providers: Record<string, unknown> }).providers;
    for (const [name, value] of Object.entries(providers)) {
      problems.push(...nameProblems(name));
      if (!isPlainObject(value)) {
        problems.push(`providers.${name}: must be an object`);
        continue;
      }
      const dto = plainToInstance(ProviderConfigDto, value, { exposeDefaultValues: true });
      const errors = flattenValidationErrors(
        validateSync(dto, VALIDATOR_OPTIONS),
        `providers.${name}`,
      );
      problems.push(...errors);
      if (errors.length === 0) registry.set(name, toProviderConfig(name, dto));
    }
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

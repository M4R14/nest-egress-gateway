import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { z } from 'zod';
import { type ProviderConfig, type Registry, registryFileSchema } from './provider-config';

export class RegistryError extends Error {
  override name = 'RegistryError';
}

/** Parses registry YAML text. Throws RegistryError with every problem listed. */
export function parseRegistry(yamlText: string, source = 'registry'): Registry {
  let raw: unknown;
  try {
    raw = load(yamlText);
  } catch (err) {
    throw new RegistryError(`${source}: invalid YAML: ${(err as Error).message}`);
  }

  const result = registryFileSchema.safeParse(raw);
  if (!result.success) {
    throw new RegistryError(`${source}: invalid config\n${z.prettifyError(result.error)}`);
  }

  const registry = new Map<string, ProviderConfig>();
  for (const [name, config] of Object.entries(result.data.providers)) {
    registry.set(name, { name, ...config });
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

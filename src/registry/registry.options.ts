export const REGISTRY_OPTIONS = Symbol('REGISTRY_OPTIONS');

export interface RegistryOptions {
  /** Path to the provider registry YAML. */
  configPath: string;
}

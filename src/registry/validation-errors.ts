import type { ValidationError } from 'class-validator';

/** Flattens class-validator's nested error tree into `path: message` lines. */
export function flattenValidationErrors(errors: ValidationError[], prefix = ''): string[] {
  const lines: string[] = [];
  for (const error of errors) {
    const path = prefix ? `${prefix}.${error.property}` : error.property;
    for (const message of Object.values(error.constraints ?? {})) {
      lines.push(`${path}: ${message}`);
    }
    lines.push(...flattenValidationErrors(error.children ?? [], path));
  }
  return lines;
}

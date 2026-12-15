import {
  hasConfiguredSecretInput,
  normalizeResolvedSecretInputString,
} from "./openclaw-runtime-config.js";

export function hasConfiguredMemorySecretInput(value: unknown): boolean {
  return hasConfiguredSecretInput(value);
}

export function resolveMemorySecretInputString(params: {
  value: unknown;
  path: string;
}): string | undefined {
  const resolved = normalizeResolvedSecretInputString(params);
  if (params.value !== undefined && typeof params.value !== "string") {
    throw new Error(`${params.path}: expected a resolved string value.`);
  }
  return resolved;
}

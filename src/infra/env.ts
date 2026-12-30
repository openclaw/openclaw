import { parseBooleanValue } from "../utils/boolean.js";
import { normalizeFsSafeNativeEnv } from "./fs-safe-env.js";
export { isFastTestRuntimeEnv, isVitestRuntimeEnv } from "./test-runtime-env.js";

const ENV_NORMALIZATION_KEY_GROUPS = [["ZAI_API_KEY", "Z_AI_API_KEY"]] as const;

export function normalizeZaiEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.ZAI_API_KEY?.trim() && env.Z_AI_API_KEY?.trim()) {
    env.ZAI_API_KEY = env.Z_AI_API_KEY;
  }
}

export function expandEnvNormalizationKeys(keys: Iterable<string>): Set<string> {
  const expanded = new Set<string>();
  for (const key of keys) {
    for (const normalizedKey of resolveEnvNormalizationKeys(key)) {
      expanded.add(normalizedKey);
    }
  }
  return expanded;
}

export function resolveEnvNormalizationKeys(key: string): readonly string[] {
  const normalizedKey = process.platform === "win32" ? key.toUpperCase() : key;
  return (
    ENV_NORMALIZATION_KEY_GROUPS.find((group) =>
      group.some((candidate) => candidate === normalizedKey),
    ) ?? [normalizedKey]
  );
}

export function isTruthyEnvValue(value?: string): boolean {
  return parseBooleanValue(value) === true;
}

export function normalizeEnv(): void {
  normalizeZaiEnv(process.env);
  normalizeFsSafeNativeEnv(process.env);
}

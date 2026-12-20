import { parseBooleanValue } from "../utils/boolean.js";
import { normalizeFsSafeNativeEnv } from "./fs-safe-env.js";
export { isFastTestRuntimeEnv, isVitestRuntimeEnv } from "./test-runtime-env.js";

const ENV_NORMALIZATION_KEY_GROUPS = [["ZAI_API_KEY", "Z_AI_API_KEY"]] as const;

export function findCaseInsensitiveEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (Object.hasOwn(env, key)) {
    return key;
  }
  const upperKey = key.toUpperCase();
  return Object.keys(env).find((candidate) => candidate.toUpperCase() === upperKey);
}

export function cloneEnvWithPlatformSemantics(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  let cloned: NodeJS.ProcessEnv = { ...env };
  if (process.platform === "win32") {
    cloned = new Proxy(cloned, {
      deleteProperty(target, property) {
        if (typeof property !== "string") {
          return Reflect.deleteProperty(target, property);
        }
        const key = findCaseInsensitiveEnvKey(target, property);
        return key ? Reflect.deleteProperty(target, key) : true;
      },
      get(target, property, receiver) {
        if (typeof property !== "string") {
          return Reflect.get(target, property, receiver);
        }
        const key = findCaseInsensitiveEnvKey(target, property);
        return key ? target[key] : Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        if (typeof property !== "string") {
          return Reflect.getOwnPropertyDescriptor(target, property);
        }
        const key = findCaseInsensitiveEnvKey(target, property);
        if (!key) {
          return undefined;
        }
        return {
          configurable: true,
          enumerable: true,
          value: target[key],
          writable: true,
        };
      },
      has(target, property) {
        return typeof property === "string"
          ? findCaseInsensitiveEnvKey(target, property) !== undefined
          : Reflect.has(target, property);
      },
      set(target, property, value) {
        if (typeof property !== "string") {
          return Reflect.set(target, property, value);
        }
        target[findCaseInsensitiveEnvKey(target, property) ?? property] = value as
          | string
          | undefined;
        return true;
      },
    });
  }
  return cloned;
}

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

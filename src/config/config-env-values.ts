import { resolveEnvNormalizationKeys } from "../infra/env.js";
import { clearFsSafeEnvFallback, fsSafeEnvInput } from "../infra/fs-safe-env.js";
import {
  isDangerousHostEnvOverrideVarName,
  isDangerousHostEnvVarName,
  normalizeEnvVarKey,
} from "../infra/host-env-security.js";
import { findCaseInsensitiveEnvKey } from "./config-env-ownership.js";
import { containsEnvVarReference } from "./env-substitution.js";
import { ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV } from "./future-version-guard.js";
import type { OpenClawConfig } from "./types.js";

export function isConfigRuntimeEnvVarAllowed(key: string, value: string): boolean {
  const upperKey = key.toUpperCase();
  return (
    Boolean(value.trim()) &&
    upperKey !== ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV &&
    upperKey !== "OPENCLAW_INCLUDE_ROOTS" &&
    upperKey !== "OPENCLAW_CONFIG_READONLY" &&
    upperKey !== "OPENCLAW_CONFIG_READONLY_NOTICE" &&
    upperKey !== "OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS" &&
    upperKey !== "OPENCLAW_DISABLE_CRON_HOST_EXECUTION" &&
    upperKey !== "OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS" &&
    upperKey !== "OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR" &&
    !isDangerousHostEnvVarName(key) &&
    !isDangerousHostEnvOverrideVarName(key) &&
    !containsEnvVarReference(value)
  );
}

export function collectConfigRuntimeEnvVars(cfg?: OpenClawConfig): Record<string, string> {
  const envConfig = cfg?.env;
  if (!envConfig) {
    return {};
  }

  const entries: Record<string, string> = {};

  const candidates = [
    ...Object.entries(envConfig.vars ?? {}),
    ...Object.entries(envConfig).filter(([key]) => key !== "shellEnv" && key !== "vars"),
  ];
  for (const [rawKey, value] of candidates) {
    if (typeof value !== "string") {
      continue;
    }
    const key = normalizeEnvVarKey(rawKey, { portable: true });
    if (key && isConfigRuntimeEnvVarAllowed(key, value)) {
      entries[key] = value;
    }
  }

  return entries;
}

export function pickConfigEnvValues(source: NodeJS.ProcessEnv, keys: readonly string[]) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const actual = process.platform === "win32" ? findCaseInsensitiveEnvKey(source, key) : key;
    const value = actual === undefined ? undefined : source[actual];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

export function configFileRecoveryInputs(config?: OpenClawConfig) {
  const vars = pickConfigEnvValues(collectConfigRuntimeEnvVars(config), [
    "OPENCLAW_PROFILE",
    "OPENCLAW_GATEWAY_PORT",
  ]);
  return {
    profile: vars.OPENCLAW_PROFILE,
    port: vars.OPENCLAW_GATEWAY_PORT ?? config?.gateway?.port,
  };
}

export type EnvSnapshotEntry = {
  key: string;
  value: string | undefined;
};

export function envSnapshotKey(key: string): string {
  return process.platform === "win32" ? key.toUpperCase() : key;
}

export function snapshotEnvByPlatformKey(
  env: Readonly<NodeJS.ProcessEnv>,
): Map<string, EnvSnapshotEntry> {
  const snapshot = new Map<string, EnvSnapshotEntry>();
  for (const [key, value] of Object.entries(fsSafeEnvInput(env))) {
    const platformKey = envSnapshotKey(key);
    if (!snapshot.has(platformKey)) {
      snapshot.set(platformKey, { key, value });
    }
  }
  return snapshot;
}

export function envSnapshotEntriesEqual(
  left: EnvSnapshotEntry | undefined,
  right: EnvSnapshotEntry | undefined,
): boolean {
  return left?.key === right?.key && left?.value === right?.value;
}

export function replaceEnvSnapshotEntry(
  env: NodeJS.ProcessEnv,
  current: EnvSnapshotEntry | undefined,
  next: EnvSnapshotEntry | undefined,
): void {
  clearFsSafeEnvFallback(env);
  if (current) {
    delete env[current.key];
  }
  if (next?.value !== undefined) {
    env[next.key] = next.value;
  }
}

export function indexConfigRuntimeEnvValues(
  entries: Record<string, string>,
): Map<string, Set<string>> {
  const allowedValues = new Map<string, Set<string>>();
  for (const [key, value] of Object.entries(entries)) {
    for (const normalizedKey of resolveEnvNormalizationKeys(key)) {
      const values = allowedValues.get(normalizedKey) ?? new Set<string>();
      values.add(value);
      allowedValues.set(normalizedKey, values);
    }
  }
  return allowedValues;
}

export function snapshotEnvProperties(
  env: Readonly<NodeJS.ProcessEnv>,
): Map<string, EnvSnapshotEntry> {
  return new Map(Object.entries(fsSafeEnvInput(env)).map(([key, value]) => [key, { key, value }]));
}

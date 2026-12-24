import { AsyncLocalStorage } from "node:async_hooks";
import { sanitizeEnvVars, validateEnvVarValue } from "../../agents/sandbox/sanitize-env-vars.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeResolvedSecretInputString } from "../../config/types.secrets.js";
import {
  isDangerousHostEnvOverrideVarName,
  isDangerousHostEnvVarName,
  normalizeEnvVarKey,
} from "../../infra/host-env-security.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { isSkillSecretOwnerUnavailable, resolveSkillConfig } from "../loading/config.js";
import { resolveSkillRuntimeConfig } from "../loading/runtime-config.js";
import { resolveSkillKey } from "../skill-key.js";
import type { SkillEntry, SkillSnapshot } from "../types.js";

const log = createSubsystemLogger("env-overrides");

type ActiveSkillEnvEntry = {
  key: string;
  value: string;
  count: number;
};

const sharedSkillEnvEntries = new Map<string, ActiveSkillEnvEntry>();
const skillEnvScope = new AsyncLocalStorage<typeof sharedSkillEnvEntries>();

export function withIsolatedSkillEnv<T>(run: () => T): T {
  return runWithAsyncStore(skillEnvScope, new Map(), run);
}

export function bindIsolatedSkillEnv() {
  const entries = skillEnvScope.getStore();
  return entries ? <T>(run: () => T) => runWithAsyncStore(skillEnvScope, entries, run) : undefined;
}

function activeSkillEnvEntries() {
  return skillEnvScope.getStore() ?? sharedSkillEnvEntries;
}

function resolveActiveSkillEnvEntryKey(key: string): string {
  return process.platform === "win32" ? key.toUpperCase() : key;
}

function hasHostSkillEnvValue(key: string): boolean {
  return typeof resolveEnvironmentValue(process.env, key) === "string";
}

function hasExternallyManagedSkillEnvValue(key: string): boolean {
  return (
    hasHostSkillEnvValue(key) && !activeSkillEnvEntries().has(resolveActiveSkillEnvEntryKey(key))
  );
}

export function getActiveSkillEnvOverlay(): Record<string, string> {
  const overlay: Record<string, string> = Object.create(null);
  for (const active of activeSkillEnvEntries().values()) {
    overlay[active.key] = active.value;
  }
  return overlay;
}

function acquireActiveSkillEnvKey(key: string, value: string): boolean {
  const entryKey = resolveActiveSkillEnvEntryKey(key);
  const entries = activeSkillEnvEntries();
  let active = entries.get(entryKey);
  if (active) {
    active.count += 1;
  } else {
    if (hasHostSkillEnvValue(key)) {
      return false;
    }
    active = { key, value, count: 1 };
    entries.set(entryKey, active);
  }
  return true;
}

function releaseActiveSkillEnvKey(entries: typeof sharedSkillEnvEntries, key: string) {
  const entryKey = resolveActiveSkillEnvEntryKey(key);
  const active = entries.get(entryKey);
  if (!active) {
    return;
  }
  active.count -= 1;
  if (active.count > 0) {
    return;
  }
  entries.delete(entryKey);
}

function isAlwaysBlockedSkillEnvKey(key: string): boolean {
  return (
    key === "__proto__" ||
    normalizeEnvVarKey(key, { portable: true }) !== key ||
    isDangerousHostEnvVarName(key) ||
    isDangerousHostEnvOverrideVarName(key) ||
    /^OPENSSL_CONF$/i.test(key)
  );
}

function sanitizeSkillEnvOverrides(params: {
  overrides: Record<string, string>;
  allowedSensitiveKeys: Set<string>;
}): ReturnType<typeof sanitizeEnvVars> {
  if (Object.keys(params.overrides).length === 0) {
    return { allowed: Object.create(null), blocked: [], warnings: [] };
  }

  const candidateOverrides: Record<string, string> = Object.create(null);
  const blocked = new Set<string>();
  for (const [key, value] of Object.entries(params.overrides)) {
    if (isAlwaysBlockedSkillEnvKey(key)) {
      blocked.add(key);
      continue;
    }
    candidateOverrides[key] = value;
  }

  const result = sanitizeEnvVars(candidateOverrides);
  const allowed: Record<string, string> = Object.create(null);
  const warnings = [...result.warnings];

  for (const [key, value] of Object.entries(result.allowed)) {
    if (isAlwaysBlockedSkillEnvKey(key)) {
      blocked.add(key);
      continue;
    }
    allowed[key] = value;
  }

  for (const key of result.blocked) {
    if (
      isAlwaysBlockedSkillEnvKey(key) ||
      !params.allowedSensitiveKeys.has(resolveActiveSkillEnvEntryKey(key))
    ) {
      blocked.add(key);
      continue;
    }
    const value = candidateOverrides[key];
    if (!value) {
      continue;
    }
    const warning = validateEnvVarValue(value);
    if (warning) {
      if (warning === "Contains null bytes") {
        blocked.add(key);
        continue;
      }
      warnings.push(`${key}: ${warning}`);
    }
    allowed[key] = value;
  }

  return { allowed, blocked: [...blocked], warnings };
}

function normalizeValidSkillEnvName(rawKey: string | null | undefined): string | null {
  if (!rawKey) {
    return null;
  }
  const normalized = normalizeEnvVarKey(rawKey, { portable: true });
  return normalized && normalized !== "__proto__" ? normalized : null;
}

function applySkillConfigEnvOverrides(params: {
  updates: string[];
  config?: OpenClawConfig;
  primaryEnv?: string | null;
  requiredEnv?: string[] | null;
  skillKey: string;
}) {
  const { updates, primaryEnv, requiredEnv, skillKey } = params;
  if (isSkillSecretOwnerUnavailable(skillKey)) {
    return;
  }
  const skillConfig = resolveSkillConfig(params.config, skillKey);
  if (!skillConfig || skillConfig.enabled === false) {
    return;
  }
  const allowedSensitiveKeys = new Set<string>();
  const normalizedPrimaryEnv = normalizeValidSkillEnvName(primaryEnv);
  if (normalizedPrimaryEnv) {
    allowedSensitiveKeys.add(resolveActiveSkillEnvEntryKey(normalizedPrimaryEnv));
  }
  for (const envName of requiredEnv ?? []) {
    const normalizedEnv = normalizeValidSkillEnvName(envName);
    if (normalizedEnv) {
      allowedSensitiveKeys.add(resolveActiveSkillEnvEntryKey(normalizedEnv));
    }
  }

  const pendingOverrides: Record<string, string> = Object.create(null);
  if (skillConfig.env) {
    for (const [rawKey, envValue] of Object.entries(skillConfig.env)) {
      const envKey = rawKey.trim();
      if (!envKey || !envValue || hasExternallyManagedSkillEnvValue(envKey)) {
        continue;
      }
      pendingOverrides[envKey] = envValue;
    }
  }

  const canInjectPrimaryEnv =
    normalizedPrimaryEnv && !hasExternallyManagedSkillEnvValue(normalizedPrimaryEnv);
  if (
    canInjectPrimaryEnv &&
    resolveEnvironmentValue(pendingOverrides, normalizedPrimaryEnv) === undefined
  ) {
    const resolvedApiKey =
      normalizeResolvedSecretInputString({
        value: skillConfig.apiKey,
        path: `${appendConfigPathSegment("skills.entries", skillKey)}.apiKey`,
      }) ?? "";
    if (resolvedApiKey) {
      pendingOverrides[normalizedPrimaryEnv] = resolvedApiKey;
    }
  }

  const sanitized = sanitizeSkillEnvOverrides({
    overrides: pendingOverrides,
    allowedSensitiveKeys,
  });

  if (sanitized.blocked.length > 0) {
    log.warn(`Blocked skill env overrides for ${skillKey}: ${sanitized.blocked.join(", ")}`);
  }
  if (sanitized.warnings.length > 0) {
    log.warn(`Suspicious skill env overrides for ${skillKey}: ${sanitized.warnings.join(", ")}`);
  }

  for (const [envKey, envValue] of Object.entries(sanitized.allowed)) {
    if (!acquireActiveSkillEnvKey(envKey, envValue)) {
      continue;
    }
    updates.push(envKey);
  }
}

function createEnvReverter(updates: string[]) {
  const entries = activeSkillEnvEntries();
  return () => {
    for (const update of updates) {
      releaseActiveSkillEnvKey(entries, update);
    }
  };
}

export function applySkillEnvOverrides(params: { skills: SkillEntry[]; config?: OpenClawConfig }) {
  const { skills } = params;
  const config = resolveSkillRuntimeConfig(params.config);
  const updates: string[] = [];

  for (const entry of skills) {
    applySkillConfigEnvOverrides({
      updates,
      config,
      primaryEnv: entry.metadata?.primaryEnv,
      requiredEnv: entry.metadata?.requires?.env,
      skillKey: resolveSkillKey(entry),
    });
  }

  return createEnvReverter(updates);
}

export function applySkillEnvOverridesFromSnapshot(params: {
  snapshot?: SkillSnapshot;
  config?: OpenClawConfig;
}) {
  const { snapshot } = params;
  const config = resolveSkillRuntimeConfig(params.config);
  const updates: string[] = [];

  for (const skill of snapshot?.skills ?? []) {
    applySkillConfigEnvOverrides({
      updates,
      config,
      primaryEnv: skill.primaryEnv,
      requiredEnv: skill.requiredEnv,
      skillKey: skill.skillKey ?? skill.name,
    });
  }

  return createEnvReverter(updates);
}

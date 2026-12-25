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
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { isSkillSecretOwnerUnavailable, resolveSkillConfig } from "../loading/config.js";
import { resolveSkillRuntimeConfig } from "../loading/runtime-config.js";
import { resolveSkillKey } from "../skill-key.js";
import type { SkillEntry, SkillSnapshot } from "../types.js";

const log = createSubsystemLogger("env-overrides");

export type SkillEnv = Readonly<Record<string, string>>;

function normalizeSkillEnvKeyCase(key: string): string {
  return process.platform === "win32" ? key.toUpperCase() : key;
}

function hasHostSkillEnvValue(key: string): boolean {
  return typeof resolveEnvironmentValue(process.env, key) === "string";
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
      !params.allowedSensitiveKeys.has(normalizeSkillEnvKeyCase(key))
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

function addSkillConfigEnv(params: {
  env: Record<string, string>;
  config?: OpenClawConfig;
  primaryEnv?: string | null;
  requiredEnv?: string[] | null;
  skillKey: string;
}) {
  const { env, primaryEnv, requiredEnv, skillKey } = params;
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
    allowedSensitiveKeys.add(normalizeSkillEnvKeyCase(normalizedPrimaryEnv));
  }
  for (const envName of requiredEnv ?? []) {
    const normalizedEnv = normalizeValidSkillEnvName(envName);
    if (normalizedEnv) {
      allowedSensitiveKeys.add(normalizeSkillEnvKeyCase(normalizedEnv));
    }
  }

  const pendingOverrides: Record<string, string> = Object.create(null);
  if (skillConfig.env) {
    for (const [rawKey, envValue] of Object.entries(skillConfig.env)) {
      const envKey = rawKey.trim();
      if (!envKey || !envValue || hasHostSkillEnvValue(envKey)) {
        continue;
      }
      pendingOverrides[envKey] = envValue;
      // Operator-authored `skills.entries.<skill>.env` values are explicit authorization to
      // inject that name even when it matches a credential-suffix pattern (e.g.
      // GOG_KEYRING_PASSWORD). Always-blocked host variables stay rejected below.
      allowedSensitiveKeys.add(envKey);
    }
  }

  const canInjectPrimaryEnv = normalizedPrimaryEnv && !hasHostSkillEnvValue(normalizedPrimaryEnv);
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
    if (resolveEnvironmentValue(env, envKey) === undefined) {
      env[envKey] = envValue;
    }
  }
}

export function resolveSkillEnv(params: {
  skills: SkillEntry[];
  config?: OpenClawConfig;
}): SkillEnv {
  const config = resolveSkillRuntimeConfig(params.config);
  const env: Record<string, string> = Object.create(null);
  for (const entry of params.skills) {
    addSkillConfigEnv({
      env,
      config,
      primaryEnv: entry.metadata?.primaryEnv,
      requiredEnv: entry.metadata?.requires?.env,
      skillKey: resolveSkillKey(entry),
    });
  }
  return env;
}

export function resolveSkillEnvFromSnapshot(params: {
  snapshot?: SkillSnapshot;
  config?: OpenClawConfig;
}): SkillEnv {
  const config = resolveSkillRuntimeConfig(params.config);
  const env: Record<string, string> = Object.create(null);
  for (const skill of params.snapshot?.skills ?? []) {
    addSkillConfigEnv({
      env,
      config,
      primaryEnv: skill.primaryEnv,
      requiredEnv: skill.requiredEnv,
      skillKey: skill.skillKey ?? skill.name,
    });
  }
  return env;
}

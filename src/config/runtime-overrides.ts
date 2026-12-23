import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { isPlainObject } from "../utils.js";
import { attachAgentListProjection } from "./agent-list-projection.js";
import { parseConfigPath, setConfigValueAtPath, unsetConfigValueAtPath } from "./config-paths.js";
import { normalizeConfigModelSelectionParent } from "./model-input-normalization.js";
import type { OpenClawConfig } from "./types.js";

type OverrideTree = Record<string, unknown>;

let overrides: OverrideTree = {};

function sanitizeOverrideValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeOverrideValue(entry, seen));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  if (seen.has(value)) {
    return {};
  }
  seen.add(value);
  const sanitized: OverrideTree = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || isBlockedObjectKey(key)) {
      continue;
    }
    sanitized[key] = sanitizeOverrideValue(entry, seen);
  }
  seen.delete(value);
  return sanitized;
}

function mergeOverrides(input: unknown, override: unknown, path: readonly string[] = []): unknown {
  let base = input;
  if (typeof base === "string" && isPlainObject(override)) {
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined || isBlockedObjectKey(key)) {
        continue;
      }
      const model = normalizeConfigModelSelectionParent(base, [...path, key], path.length - 1);
      if (model) {
        base = model;
        break;
      }
    }
  }
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override;
  }
  const next: OverrideTree = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined || isBlockedObjectKey(key)) {
      continue;
    }
    next[key] = mergeOverrides(base[key], value, [...path, key]);
  }
  return next;
}

function applyOverrideTree(cfg: OpenClawConfig, overrideTree: OverrideTree): OpenClawConfig {
  const next = mergeOverrides(cfg, overrideTree) as OpenClawConfig;
  if (next.agents === cfg.agents) {
    return next;
  }
  return attachAgentListProjection(next);
}

export function getConfigOverrides(): OverrideTree {
  return overrides;
}

export function resetConfigOverrides(): void {
  overrides = {};
}

export function setConfigOverride(pathRaw: string, value: unknown): Result<string[], string> {
  const parsed = parseConfigPath(pathRaw);
  if (!parsed.ok) {
    return err(parsed.error);
  }
  setConfigValueAtPath(overrides, parsed.path, sanitizeOverrideValue(value));
  return ok(parsed.path);
}

export function unsetConfigOverride(pathRaw: string): Result<boolean, string> {
  const parsed = parseConfigPath(pathRaw);
  if (!parsed.ok) {
    return err(parsed.error);
  }
  return ok(unsetConfigValueAtPath(overrides, parsed.path));
}

export function applyConfigOverrides(cfg: OpenClawConfig): OpenClawConfig {
  if (Object.keys(overrides).length === 0) {
    return cfg;
  }
  return applyOverrideTree(cfg, overrides);
}

export function captureConfigOverrideApplier(): (cfg: OpenClawConfig) => OpenClawConfig {
  const capturedOverrides = structuredClone(overrides);
  if (Object.keys(capturedOverrides).length === 0) {
    return (cfg) => cfg;
  }
  return (cfg) => applyOverrideTree(cfg, capturedOverrides);
}

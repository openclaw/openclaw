import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { isPlainObject } from "../utils.js";
import { attachAgentListProjection } from "./agent-list-projection.js";
import {
  getConfigValueAtPath,
  parseConfigPath,
  setConfigValueAtPath,
  unsetConfigValueAtPath,
} from "./config-paths.js";
import { normalizeConfigModelSelectionParent } from "./model-input-normalization.js";
import type { OpenClawConfig } from "./types.js";

type OverrideTree = Record<string, unknown>;

let overrides: OverrideTree = {};
let explicitPaths = new Map<string, readonly string[]>();

function syncExplicitPaths(path?: readonly string[], value?: unknown): void {
  for (const [key, explicitPath] of explicitPaths) {
    if (!isPlainObject(getConfigValueAtPath(overrides, explicitPath))) {
      explicitPaths.delete(key);
    }
  }
  const queue: Array<[readonly string[], unknown]> = path ? [[[...path], value]] : [];
  for (const [at, next] of queue) {
    if (isPlainObject(next)) {
      explicitPaths.set(JSON.stringify(at), at);
      for (const [key, entry] of Object.entries(next)) {
        queue.push([[...at, key], entry]);
      }
    }
  }
}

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

function mergeOverrides(
  base: unknown,
  override: unknown,
  explicit: ReadonlyMap<string, readonly string[]>,
  path: readonly string[] = [],
): unknown {
  if (typeof base === "string" && isPlainObject(override) && !explicit.has(JSON.stringify(path))) {
    const model = Object.entries(override)
      .filter(([key, value]) => value !== undefined && !isBlockedObjectKey(key))
      .map(([key]) => normalizeConfigModelSelectionParent(base, [...path, key], path.length - 1))
      .find(Boolean);
    if (model) {
      return mergeOverrides(model, override, explicit, path);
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
    next[key] = mergeOverrides(base[key], value, explicit, [...path, key]);
  }
  return next;
}

function applyOverrideTree(
  cfg: OpenClawConfig,
  tree: OverrideTree,
  explicit: ReadonlyMap<string, readonly string[]> = explicitPaths,
) {
  const next = mergeOverrides(cfg, tree, explicit) as OpenClawConfig;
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
  explicitPaths = new Map();
}

export function setConfigOverride(pathRaw: string, value: unknown): Result<string[], string> {
  const parsed = parseConfigPath(pathRaw);
  if (!parsed.ok) {
    return err(parsed.error);
  }
  const sanitized = sanitizeOverrideValue(value);
  setConfigValueAtPath(overrides, parsed.path, sanitized);
  syncExplicitPaths(parsed.path, sanitized);
  return ok(parsed.path);
}

export function unsetConfigOverride(pathRaw: string): Result<boolean, string> {
  const parsed = parseConfigPath(pathRaw);
  if (!parsed.ok) {
    return err(parsed.error);
  }
  const removed = unsetConfigValueAtPath(overrides, parsed.path);
  if (removed) {
    syncExplicitPaths();
  }
  return ok(removed);
}

export function applyConfigOverrides(cfg: OpenClawConfig): OpenClawConfig {
  if (Object.keys(overrides).length === 0) {
    return cfg;
  }
  return applyOverrideTree(cfg, overrides);
}

export function captureConfigOverrideApplier(): (cfg: OpenClawConfig) => OpenClawConfig {
  const capturedOverrides = structuredClone(overrides);
  const capturedExplicit = new Map(explicitPaths);
  if (Object.keys(capturedOverrides).length === 0) {
    return (cfg) => cfg;
  }
  return (cfg) => applyOverrideTree(cfg, capturedOverrides, capturedExplicit);
}

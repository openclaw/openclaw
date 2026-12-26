import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { isPlainObject, resolveUserPath } from "../utils.js";
import { attachAgentListProjection } from "./agent-list-projection.js";
import {
  applyContextPruningDefaults,
  applyAgentDefaults,
  applyMessageDefaults,
  applyModelDefaults,
  applySessionDefaults,
} from "./defaults.js";
import { copyConfigModelIdNormalizationPolicies } from "./model-provider-rows.js";
import { normalizeExecSafeBinProfilesInConfig } from "./normalize-exec-safe-bin.js";
import { captureConfigResolutionFactsThroughRewrite } from "./resolution-facts.js";
import { projectSkillWorkshopPluginPolicy } from "./skill-workshop-plugin-migration.js";
import { normalizeTalkConfig } from "./talk.js";
import type { OpenClawConfig, ResolvedSourceConfig, RuntimeConfig } from "./types.js";

const PATH_VALUE_RE = /^~(?=$|[\\/])/;
const PATH_KEY_RE = /(dir|path|paths|file|root|workspace)$/i;
const PATH_LIST_KEYS = new Set(["paths", "pathPrepend"]);

export function asResolvedSourceConfig(config: OpenClawConfig): ResolvedSourceConfig {
  return config as ResolvedSourceConfig;
}

export function asRuntimeConfig(config: OpenClawConfig): RuntimeConfig {
  return config as RuntimeConfig;
}

export function materializeRuntimeConfig(
  config: OpenClawConfig,
  options: {
    env?: NodeJS.ProcessEnv;
    homedir?: () => string;
    manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
    loadManifestRegistry?: () => Pick<PluginManifestRegistry, "plugins"> | undefined;
  } = {},
): RuntimeConfig {
  const carryResolutionFacts = captureConfigResolutionFactsThroughRewrite(config);
  let next = applyMessageDefaults(config);
  next = applySessionDefaults(next);
  next = applyAgentDefaults(next);
  next = applyContextPruningDefaults(next, options);
  const modelNormalized = applyModelDefaults(next, {
    manifestRegistry: options.manifestRegistry,
    loadManifestRegistry: options.loadManifestRegistry,
  });
  next = modelNormalized;
  next = normalizeTalkConfig(next);
  next = projectSkillWorkshopPluginPolicy(next).config;
  function normalizeAny(key: string | undefined, value: unknown): unknown {
    if (typeof value === "string") {
      return key &&
        PATH_VALUE_RE.test(value.trim()) &&
        (PATH_KEY_RE.test(key) || PATH_LIST_KEYS.has(key))
        ? resolveUserPath(value, options.env, options.homedir)
        : value;
    }
    if (Array.isArray(value)) {
      const normalizeChildren = Boolean(key && PATH_LIST_KEYS.has(key));
      return value.map((entry) =>
        normalizeAny(typeof entry === "string" && normalizeChildren ? key : undefined, entry),
      );
    }
    if (isPlainObject(value)) {
      for (const [childKey, childValue] of Object.entries(value)) {
        const normalized = normalizeAny(childKey, childValue);
        if (normalized !== childValue) {
          value[childKey] = normalized;
        }
      }
    }
    return value;
  }
  normalizeAny(undefined, next);
  normalizeExecSafeBinProfilesInConfig(next);
  carryResolutionFacts(next);
  const runtimeConfig = next.agents?.entries ? attachAgentListProjection(next) : next;
  copyConfigModelIdNormalizationPolicies(modelNormalized, runtimeConfig);
  return asRuntimeConfig(runtimeConfig);
}

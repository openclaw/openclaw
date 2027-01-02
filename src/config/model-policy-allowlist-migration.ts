import { isRecord } from "../utils.js";
import { normalizeAgentModelRefForConfig } from "./model-input.js";
import { createModelPolicyRefValidator } from "./model-policy-ref.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "./runtime-source-projection.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export function hasModelPolicyAllowlistMigrationMarker(value: unknown): boolean {
  return (
    isRecord(value) &&
    isRecord(value.meta) &&
    isRecord(value.meta.migrations) &&
    value.meta.migrations.modelPolicyAllowlist === true
  );
}

export function hasExplicitModelPolicyAllow(value: unknown): boolean {
  return isRecord(value) && Object.hasOwn(value, "allow");
}

/**
 * Resolves the legacy default model allowlist from the config the operator authored.
 *
 * A provider's runtime defaults add keys to `agents.defaults.models` that nobody authored
 * (for example Anthropic's `cacheRetention` entries). Those keys are metadata, not a sender
 * allowlist, so reading the runtime config would turn them into an accidental restriction.
 */
export function computeAuthoredModelPolicyAllowlist(
  cfg: OpenClawConfig | undefined,
): string[] | null {
  if (!cfg) {
    return null;
  }
  const authored = projectConfigOntoRuntimeSourceSnapshot(cfg);
  const refs = computeModelPolicyAllowlist({
    root: cfg,
    defaults: {
      modelPolicy: cfg.agents?.defaults?.modelPolicy,
      models: authored.agents?.defaults?.models,
    },
  });
  return refs ? [...new Set(refs.map(normalizeAgentModelRefForConfig))] : null;
}

export function computeModelPolicyAllowlist(params: {
  root: unknown;
  defaults: unknown;
}): string[] | null {
  if (hasModelPolicyAllowlistMigrationMarker(params.root)) {
    return null;
  }
  return collectLegacyDefaultModelAllowRefs(params.defaults);
}

function collectLegacyDefaultModelAllowRefs(defaults: unknown): string[] | null {
  if (!isRecord(defaults)) {
    return null;
  }
  if (isRecord(defaults.modelPolicy)) {
    return null;
  }
  if (!isRecord(defaults.models)) {
    return null;
  }
  const refs = Object.keys(defaults.models).filter((key) => key.trim().length > 0);
  return refs.length > 0 ? refs : null;
}

export function materializeModelPolicyAllowlist(
  cfg: OpenClawConfig,
  previousConfig: unknown = cfg,
): { kind: "complete" | "deferred"; config: OpenClawConfig } {
  const previousAgents = isRecord(previousConfig) ? previousConfig.agents : undefined;
  const allow = isRecord(cfg.agents?.defaults?.modelPolicy)
    ? null
    : computeModelPolicyAllowlist({
        root: previousConfig,
        defaults: isRecord(previousAgents) ? previousAgents.defaults : undefined,
      });
  if (allow && !allow.every(createModelPolicyRefValidator(cfg.agents?.defaults?.models))) {
    const migrations = { ...cfg.meta?.migrations };
    delete migrations.modelPolicyAllowlist;
    return {
      kind: "deferred",
      config: hasModelPolicyAllowlistMigrationMarker(cfg)
        ? { ...cfg, meta: { ...cfg.meta, migrations } }
        : cfg,
    };
  }
  return {
    kind: "complete",
    config: {
      ...cfg,
      ...(allow
        ? {
            agents: {
              ...cfg.agents,
              defaults: { ...cfg.agents?.defaults, modelPolicy: { allow } },
            },
          }
        : {}),
      meta: { ...cfg.meta, migrations: { ...cfg.meta?.migrations, modelPolicyAllowlist: true } },
    },
  };
}

export function projectIncludeModelPolicyWrite(params: {
  config: OpenClawConfig;
  previousConfig: OpenClawConfig;
  explicitSetPaths?: readonly (readonly string[])[];
}): OpenClawConfig {
  const previous = params.previousConfig;
  if (hasModelPolicyAllowlistMigrationMarker(previous)) {
    return params.config;
  }
  let config = params.config;
  const defaults = config.agents?.defaults;
  if (
    isRecord(config.agents) &&
    (defaults === undefined || isRecord(defaults)) &&
    defaults?.modelPolicy === undefined &&
    isRecord(previous.agents?.defaults?.modelPolicy)
  ) {
    config = {
      ...config,
      agents: { ...config.agents, defaults: { ...defaults, modelPolicy: {} } },
    };
  }
  const markerPath = ["meta", "migrations", "modelPolicyAllowlist"];
  if (
    params.explicitSetPaths?.some(
      (segments) =>
        segments.length <= markerPath.length && segments.every((part, i) => part === markerPath[i]),
    ) ||
    !hasModelPolicyAllowlistMigrationMarker(config) ||
    !isRecord(config.agents?.defaults?.modelPolicy)
  ) {
    return config;
  }
  const { modelPolicyAllowlist: _marker, ...migrations } = config.meta?.migrations ?? {};
  const { migrations: _migrations, ...meta } = config.meta ?? {};
  const retainedMeta =
    Object.keys(migrations).length > 0 || previous.meta?.migrations
      ? { ...meta, migrations }
      : meta;
  const { meta: _meta, ...rest } = config;
  return Object.keys(retainedMeta).length > 0 || previous.meta
    ? { ...rest, meta: retainedMeta }
    : rest;
}

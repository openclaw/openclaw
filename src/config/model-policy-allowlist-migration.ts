// Shared legacy model allowlist detection for runtime, doctor, and config writes.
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

/** A per-agent policy replaces inherited defaults only when it owns `allow`. */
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
    root: authored,
    defaults: authored.agents?.defaults,
  });
  return refs ? [...new Set(refs.map(normalizeAgentModelRefForConfig))] : null;
}

export function computeModelPolicyAllowlist(params: {
  root: unknown;
  defaults: unknown;
}): string[] | null {
  // Unmarked persisted configs are indistinguishable from shipped legacy configs.
  // Preserve their restrictions until doctor or a config write stamps the marker.
  if (hasModelPolicyAllowlistMigrationMarker(params.root)) {
    return null;
  }
  return collectLegacyDefaultModelAllowRefs(params.defaults);
}

function collectLegacyDefaultModelAllowRefs(defaults: unknown): string[] | null {
  if (!isRecord(defaults)) {
    return null;
  }
  // An explicit modelPolicy object (even `{}`, which means allow-any) opts into the
  // new semantics, so a sibling models map stays metadata-only and is never read as
  // a legacy allowlist.
  if (isRecord(defaults.modelPolicy)) {
    return null;
  }
  if (!isRecord(defaults.models)) {
    return null;
  }
  const refs = Object.keys(defaults.models).filter((key) => key.trim().length > 0);
  return refs.length > 0 ? refs : null;
}

/** Materialize a whole legacy restriction, or retain its shipped dynamic-map semantics. */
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
    // Bare refs depend on the effective agent/provider catalog. Without that context,
    // keep the entire legacy map active; a partial/empty explicit policy can widen access.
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

/** Keep model-policy intent self-contained when only an included file can be written. */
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
    // Removing an explicit policy means unrestricted. A root write records that
    // with its marker; an include write must retain the existing empty-policy form.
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
  // The explicit policy already selects the new semantics. Do not make this
  // single-file migration depend on writing a redundant marker in the root.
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

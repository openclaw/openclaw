import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { hasConfiguredProviderModelRef } from "../agents/configured-provider-model.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  resolveConfiguredModelFallbacks,
  resolveFallbackModelSelection,
  resolveImageModelSelection,
  resolveModelRefFromString,
} from "../agents/model-selection-resolve.js";
import {
  listModelAliasCandidates,
  resolveConfiguredModelRef,
  resolveModelRefWithConfiguredAliases,
} from "../agents/model-selection-shared.js";
import { resolveAgentModelFallbackValues } from "./model-input.js";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentEntryConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function catalogInputs(config: OpenClawConfig) {
  const agents = config.agents;
  const agentInputs = (agent: AgentDefaultsConfig | AgentEntryConfig = {}) => ({
    workspace: agent.workspace,
    model: agent.model,
    utilityModel: agent.utilityModel,
    subagentModel: agent.subagents?.model,
    modelProfile: agent.modelProfile,
    modelPolicy: agent.modelPolicy,
    params: agent.params,
    models: Object.entries(agent.models ?? {}).map(
      ([ref, { alias: _alias, streaming: _streaming, ...options }]) => [ref, options],
    ),
  });
  return {
    models: config.models,
    refs: collectConfiguredModelRefs(config),
    ownership: agents?.ownership,
    defaults: agentInputs(agents?.defaults),
    entries:
      agents?.entries &&
      Object.entries(agents.entries).map(([id, entry]) => ({
        id,
        agentDir: entry.agentDir,
        runtime: entry.runtime,
        catalog: agentInputs(entry),
      })),
    selection: {
      systemAgent: agents?.defaults?.systemAgent,
      authInheritance: agents?.defaults?.authInheritance,
    },
  };
}

function fallbackTargets(cfg: OpenClawConfig, agentId?: string) {
  const rawRefs = resolveConfiguredModelFallbacks({ cfg, agentId });
  if (!rawRefs.length) {
    return [];
  }
  const { defaultProvider, aliasIndex, allowPluginModelAliases } = resolveFallbackModelSelection({
    cfg,
    agentId,
  });
  return rawRefs.map(
    (raw) =>
      resolveModelRefFromString({
        cfg,
        agentId,
        raw,
        defaultProvider,
        aliasIndex,
        allowPluginNormalization: allowPluginModelAliases,
      })?.ref,
  );
}

function imageTargets(cfg: OpenClawConfig) {
  const { primary, defaultProvider, aliasIndex } = resolveImageModelSelection({ cfg });
  return [
    ...(primary ? [primary] : []),
    ...resolveAgentModelFallbackValues(cfg.agents?.defaults?.imageModel),
  ].map((raw) => resolveModelRefFromString({ cfg, raw, defaultProvider, aliasIndex })?.ref);
}

function aliasSelectionChanged(
  before: OpenClawConfig,
  after: OpenClawConfig,
  refs: ReturnType<typeof collectConfiguredModelRefs>,
): boolean {
  const scope = () => ({ primary: false, fallbacks: false, other: new Set<string>() });
  const shared = scope();
  let image = false;
  const local = new Map<string, ReturnType<typeof scope>>();
  for (const { kind, path, value } of refs) {
    if (kind !== "selector") {
      continue;
    }
    const { model } = splitTrailingAuthProfile(value);
    if (
      hasConfiguredProviderModelRef(before, model, true) &&
      hasConfiguredProviderModelRef(after, model, true)
    ) {
      continue;
    }
    const agentId = /^agents\.entries\.([^.]+)\./.exec(path)?.[1];
    const target = agentId ? (local.get(agentId) ?? scope()) : shared;
    if (agentId) {
      local.set(agentId, target);
    }
    if (/^agents\.(defaults|entries\.[^.]+)\.model(\.|$)/.test(path)) {
      if (path.includes(".model.fallbacks.")) {
        target.fallbacks = true;
      } else {
        target.primary = true;
      }
    } else if (/^agents\.defaults\.imageModel(\.|$)/.test(path)) {
      image = true;
    } else {
      target.other.add(value);
    }
  }
  const changed = (agentId?: string) => {
    const entry = agentId ? local.get(agentId) : undefined;
    const primary = shared.primary || entry?.primary;
    const fallbacks = shared.fallbacks || entry?.fallbacks;
    const imageModel = !agentId && image;
    if (!primary && !fallbacks && !imageModel && !shared.other.size && !entry?.other.size) {
      return false;
    }
    if (
      isDeepStrictEqual(
        listModelAliasCandidates(before, agentId),
        listModelAliasCandidates(after, agentId),
      )
    ) {
      return false;
    }
    const selectors = new Set([...shared.other, ...(entry?.other ?? [])]);
    const resolved = (cfg: OpenClawConfig) => {
      const params = { cfg, agentId, defaultProvider: DEFAULT_PROVIDER };
      return {
        primary: primary ? resolveConfiguredModelRef(params) : undefined,
        fallbacks: fallbacks ? fallbackTargets(cfg, agentId) : undefined,
        image: imageModel ? imageTargets(cfg) : undefined,
        acp:
          primary && agentId && cfg.agents?.entries?.[agentId]?.runtime?.type === "acp"
            ? resolveConfiguredModelRef(params, "acp")
            : undefined,
        other: Array.from(
          selectors,
          (raw) => resolveModelRefWithConfiguredAliases({ ...params, raw })?.ref,
        ),
      };
    };
    return !isDeepStrictEqual(resolved(before), resolved(after));
  };
  return changed() || Object.keys(after.agents?.entries ?? {}).some(changed);
}

export function compareCatalogInputs(before: OpenClawConfig, after: OpenClawConfig) {
  const previous = catalogInputs(before);
  const next = catalogInputs(after);
  const selectionChanged =
    !isDeepStrictEqual(previous.selection, next.selection) ||
    aliasSelectionChanged(before, after, next.refs);
  return {
    selectionChanged,
    sameCatalogInputs: !selectionChanged && isDeepStrictEqual(previous, next),
  };
}

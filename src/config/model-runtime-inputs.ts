import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { resolveNativeModelPrimary } from "../agents/agent-scope-config.js";
import { hasConfiguredProviderModelRef } from "../agents/configured-provider-model.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  resolvePreparedModelFallbackRefs,
  resolveFallbackModelSelection,
  resolveImageModelSelection,
  resolveModelRefFromString,
} from "../agents/model-selection-resolve.js";
import {
  listModelAliasCandidates,
  resolveConfiguredModelRef,
  resolveSimpleCompletionRef,
} from "../agents/model-selection-shared.js";
import {
  resolveUtilityDeclaration,
  resolveUtilityRefs,
} from "../agents/utility-model-selection.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "./model-input.js";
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

function fallbackTargets(cfg: OpenClawConfig, agentId: string | undefined, rawRefs: string[]) {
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

function modelTargets(cfg: OpenClawConfig, agentId?: string) {
  const params = { cfg, agentId, defaultProvider: DEFAULT_PROVIDER };
  const primary = resolveConfiguredModelRef(params);
  const native = agentId
    ? resolveNativeModelPrimary(cfg, agentId)
    : resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  const utility = readUtilityModelSetting(cfg, agentId);
  const fallbacks = resolvePreparedModelFallbackRefs(cfg, agentId);
  const utilityRefs = utility.kind === "disabled" ? [] : utility.fallbacks;
  fallbacks.push(...utilityRefs);
  const completion = (raw: string) =>
    resolveSimpleCompletionRef({
      cfg,
      agentId,
      raw,
      defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
    }).resolved?.ref;
  return {
    primary,
    acp:
      agentId && cfg.agents?.entries?.[agentId]?.runtime?.type === "acp"
        ? resolveConfiguredModelRef(params, "acp")
        : undefined,
    completion: native ? completion(native) : undefined,
    utility: utility.kind === "explicit" ? completion(utility.modelRef) : undefined,
    utilityChoices: utilityRefs.length
      ? resolveUtilityRefs({
          cfg,
          agentId,
          raws: utilityRefs,
          plugins: undefined,
          providerFallback: primary?.provider ?? DEFAULT_PROVIDER,
        }).map(({ resolved }) => resolved?.ref)
      : undefined,
    fallbacks: fallbackTargets(cfg, agentId, fallbacks),
    image: !agentId && cfg.agents?.defaults?.imageModel ? imageTargets(cfg) : undefined,
  };
}

function declaredUtilityTarget(cfg: OpenClawConfig, agentId?: string) {
  if (readUtilityModelSetting(cfg, agentId).kind !== "auto") {
    return undefined;
  }
  const snapshot = getCurrentPluginMetadataSnapshot({
    config: cfg,
    allowWorkspaceScopedSnapshot: true,
  });
  if (!snapshot) {
    return undefined;
  }
  const primary = resolveConfiguredModelRef({
    cfg,
    agentId,
    defaultProvider: DEFAULT_PROVIDER,
    manifestPlugins: snapshot,
  });
  if (!primary) {
    return undefined;
  }
  const { declaredModelId } = resolveUtilityDeclaration(snapshot, primary.provider, primary.model);
  return declaredModelId
    ? resolveSimpleCompletionRef({
        cfg,
        agentId,
        defaultProvider: primary.provider,
        raw: `${primary.provider}/${declaredModelId}`,
        manifestPlugins: snapshot,
      }).resolved?.ref
    : undefined;
}

function aliasSelectionChanged(
  before: OpenClawConfig,
  after: OpenClawConfig,
  refs: ReturnType<typeof collectConfiguredModelRefs>,
): boolean {
  const scopes = new Set<string | undefined>();
  const unverified = new Set<string | undefined>();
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
    scopes.add(agentId);
    if (
      !/^agents\.(defaults|entries\.[^.]+)\.(model|utilityModel|subagents\.model)(\.|$)/.test(
        path,
      ) &&
      !/^agents\.defaults\.imageModel(\.|$)/.test(path)
    ) {
      unverified.add(agentId);
    }
  }
  const changed = (agentId?: string) => {
    if (
      isDeepStrictEqual(
        listModelAliasCandidates(before, agentId),
        listModelAliasCandidates(after, agentId),
      )
    ) {
      return false;
    }
    return (
      unverified.has(undefined) ||
      unverified.has(agentId) ||
      !isDeepStrictEqual(
        declaredUtilityTarget(before, agentId),
        declaredUtilityTarget(after, agentId),
      ) ||
      ((scopes.has(undefined) || scopes.has(agentId)) &&
        !isDeepStrictEqual(modelTargets(before, agentId), modelTargets(after, agentId)))
    );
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

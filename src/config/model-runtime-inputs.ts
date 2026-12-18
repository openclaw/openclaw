import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  listAgentIds,
  resolveAgentEntry,
  resolveNativeModelPrimary,
  withAgentRosterFactsBatch,
} from "../agents/agent-scope-config.js";
import { hasConfiguredProviderModelRef } from "../agents/configured-provider-model.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { resolveConfiguredImageModelRefs } from "../agents/image-model-config.js";
import {
  resolveFallbackCandidatesUncached,
  resolveIndependentFallbackRoutes,
  resolveImageFallbackCandidates,
  resolveIndependentImageRetries,
} from "../agents/model-fallback-routes.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  resolveAutomaticSpawnFallbacks,
  resolveConfiguredSubagentSpawnModelSelection,
  resolveSubagentConfiguredModelSelection,
  resolveSubagentSpawnModelSelection,
} from "../agents/model-selection-config.js";
import { resolvePreparedModelFallbackInputs } from "../agents/model-selection-resolve.js";
import {
  listModelAliasCandidates,
  resolveConfiguredModelRef,
  resolveModelRefWithConfiguredAliases,
} from "../agents/model-selection-shared.js";
import { resolveUtilityRefs } from "../agents/utility-model-selection.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveAgentModelPrimaryValue } from "./model-input.js";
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
      providerOrder: Object.keys(config.models?.providers ?? {}),
      systemAgent: agents?.defaults?.systemAgent,
      authInheritance: agents?.defaults?.authInheritance,
    },
  };
}

const imageRouteKeys = ["imageModel", "pdfModel"] as const;

function configuredImageRoutes(cfg: OpenClawConfig) {
  return imageRouteKeys.map((key) => {
    const model = cfg.agents?.defaults?.[key];
    if (!model) {
      return undefined;
    }
    const imageModel = resolveConfiguredImageModelRefs({
      cfg,
      imageModelConfig: typeof model === "string" ? { primary: model } : model,
    });
    const effective = {
      ...cfg,
      agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, imageModel } },
    };
    return {
      configured: resolveImageFallbackCandidates({ cfg: effective }),
      retries: resolveIndependentImageRetries({ cfg: effective }),
    };
  });
}

function modelTargets(cfg: OpenClawConfig, agentId?: string) {
  let image: ReturnType<typeof configuredImageRoutes> | undefined;
  if (!agentId) {
    try {
      image = configuredImageRoutes(cfg);
    } catch {
      return undefined;
    }
  }
  const params = { cfg, agentId, defaultProvider: DEFAULT_PROVIDER };
  const primary = resolveConfiguredModelRef(params);
  const native = agentId
    ? resolveNativeModelPrimary(cfg, agentId)
    : resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  const spawn =
    agentId && primary
      ? resolveSubagentSpawnModelSelection({ cfg, agentId }).model
      : agentId
        ? resolveConfiguredSubagentSpawnModelSelection({ cfg, agentId })
        : undefined;
  const metadata = spawn
    ? getCurrentPluginMetadataSnapshot({ config: cfg, allowWorkspaceScopedSnapshot: true })
    : undefined;
  const spawnTarget = spawn
    ? resolveModelRefWithConfiguredAliases({
        cfg,
        agentId,
        defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
        raw: spawn,
        manifestPlugins: metadata?.plugins,
      })?.ref
    : undefined;
  const utility = readUtilityModelSetting(cfg, agentId);
  const prepared = resolvePreparedModelFallbackInputs(cfg, agentId);
  const utilityRefs = utility.kind === "disabled" ? [] : utility.fallbacks;
  if (!primary && utilityRefs.length > 0) {
    return undefined;
  }
  const route = {
    cfg,
    agentId,
    provider: primary?.provider,
    model: primary?.model,
    requestedRouteResolution: "resolved" as const,
  };
  const spawnRetries = agentId ? resolveAutomaticSpawnFallbacks(cfg, agentId) : undefined;
  const spawnInputs = {
    ...route,
    allowPluginNormalization: false,
    manifestPlugins: metadata?.plugins,
    fallbacksOverride: spawnRetries,
  };
  const completion = (raw: string) =>
    resolveModelRefWithConfiguredAliases({
      cfg,
      agentId,
      raw: splitTrailingAuthProfile(raw).model,
      defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
    })?.ref;
  const utilityTarget = utility.kind === "explicit" ? completion(utility.modelRef) : undefined;
  const utilityInputs = { ...route, ...utilityTarget, fallbacksOverride: utilityRefs };
  const utilityChoices = utilityRefs.length
    ? resolveUtilityRefs({
        cfg,
        agentId,
        raws: utility.kind === "explicit" ? [utility.modelRef, ...utilityRefs] : utilityRefs,
        plugins: undefined,
        providerFallback: primary?.provider ?? DEFAULT_PROVIDER,
      })
    : [];
  const utilityKeys = new Set(
    utilityChoices.map(({ resolved, split }) => {
      if (!resolved) {
        return undefined;
      }
      const key = buildModelCatalogRef(resolved.ref.provider, resolved.ref.model);
      return utility.kind === "explicit" ? key : JSON.stringify([key, split.profile]);
    }),
  );
  return {
    primary,
    acp:
      agentId && resolveAgentEntry(cfg, agentId)?.runtime?.type === "acp"
        ? resolveConfiguredModelRef(params, "acp")
        : undefined,
    completion: native ? completion(native) : undefined,
    spawn: spawnTarget,
    spawnRetries:
      spawnRetries?.length && agentId
        ? resolveSubagentConfiguredModelSelection({ cfg, agentId, includeAgentPrimary: false }) &&
          spawnTarget
          ? resolveFallbackCandidatesUncached({
              ...spawnInputs,
              provider: spawnTarget.provider,
              model: spawnTarget.model,
            })
          : resolveIndependentFallbackRoutes(spawnInputs)
        : undefined,
    utility: utilityTarget,
    utilityChoices: utility.kind === "explicit" ? utilityKeys : [...utilityKeys],
    preparedFallbacks: resolveFallbackCandidatesUncached({ ...route, ...prepared }),
    fallbacks: resolveIndependentFallbackRoutes(route),
    utilityFallbacks: utilityRefs.length
      ? utilityTarget
        ? resolveFallbackCandidatesUncached(utilityInputs)
        : resolveIndependentFallbackRoutes(utilityInputs)
      : undefined,
    image,
  };
}

function declaredUtilityTargets(
  cfg: OpenClawConfig,
  agentId: string | undefined,
  snapshot: ReturnType<typeof getCurrentPluginMetadataSnapshot>,
) {
  if (readUtilityModelSetting(cfg, agentId).kind !== "auto") {
    return [];
  }
  const targets = [];
  for (const plugin of snapshot?.plugins ?? []) {
    for (const [provider, declaration] of Object.entries(plugin.modelCatalog?.providers ?? {})) {
      for (const id of [
        declaration.defaultUtilityModel,
        ...Object.values(declaration.defaultUtilityModels ?? {}),
      ]) {
        if (!id?.trim()) {
          continue;
        }
        const raw = `${provider}/${id.trim()}`;
        if (!hasConfiguredProviderModelRef(cfg, raw, true)) {
          targets.push(
            resolveUtilityRefs({
              cfg,
              agentId,
              raws: [raw],
              plugins: snapshot?.plugins,
              providerFallback: provider,
            })[0]?.resolved?.ref,
          );
        }
      }
    }
  }
  return targets;
}

function aliasSelectionChanged(
  before: OpenClawConfig,
  after: OpenClawConfig,
  refs: ReturnType<typeof collectConfiguredModelRefs>,
): boolean {
  const ids = [undefined, ...listAgentIds(after)];
  const aliases = (cfg: OpenClawConfig) =>
    withAgentRosterFactsBatch(cfg, () => ids.map((id) => listModelAliasCandidates(cfg, id)));
  const previous = aliases(before);
  const next = aliases(after);
  const changed = ids.filter((_, index) => !isDeepStrictEqual(previous[index], next[index]));
  if (!changed.length) {
    return false;
  }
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
    const agentKey = /^agents\.entries\.([^.]+)\./.exec(path)?.[1];
    const agentId = agentKey ? normalizeAgentId(agentKey) : undefined;
    scopes.add(agentId);
    if (
      !/^agents\.(defaults|entries\.[^.]+)\.(model|utilityModel|subagents\.model)(\.|$)/.test(
        path,
      ) &&
      !imageRouteKeys.some(
        (key) => path === `agents.defaults.${key}` || path.startsWith(`agents.defaults.${key}.`),
      )
    ) {
      unverified.add(agentId);
    }
  }
  if (unverified.has(undefined) || changed.some((id) => unverified.has(id))) {
    return true;
  }
  const selected = changed.filter((id) => scopes.has(undefined) || scopes.has(id));
  const routes = (cfg: OpenClawConfig) =>
    withAgentRosterFactsBatch(cfg, () => selected.map((id) => modelTargets(cfg, id)));
  const baseline = routes(before);
  if (baseline.includes(undefined) || !isDeepStrictEqual(baseline, routes(after))) {
    return true;
  }
  const declared = (cfg: OpenClawConfig) =>
    withAgentRosterFactsBatch(cfg, () => {
      const snapshot = getCurrentPluginMetadataSnapshot({
        config: cfg,
        allowWorkspaceScopedSnapshot: true,
      });
      return changed.map((id) => declaredUtilityTargets(cfg, id, snapshot));
    });
  return !isDeepStrictEqual(declared(before), declared(after));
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

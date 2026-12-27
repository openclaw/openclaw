import {
  resolveSupportedThinkingLevelFromProfile,
  type ThinkLevel,
} from "../../auto-reply/thinking.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadGatewayModelCatalogSnapshot } from "../../gateway/server-model-catalog.js";
import { resolveSessionPatchThinkingProfile } from "../../gateway/sessions-patch-thinking.js";
import { resolveAgentConfig } from "../agent-scope.js";
import type { ModelCatalogSnapshot } from "../model-catalog.types.js";
import {
  resolveSubagentModelAndThinkingPlan,
  splitModelRef,
} from "../subagents/spawn/subagent-spawn-plan.js";
import { resolveRequesterPreferences } from "../subagents/spawn/subagent-spawn-requester-prefs.js";
import { resolveEffectiveAgentRuntime } from "../thinking-runtime.js";

/**
 * `sessions.create` validates thinking against the concrete runtime row it
 * selects from `routeVariants`, so the clamp needs the whole prepared snapshot
 * rather than a bare row list.
 */
export type VisibleChildModelCatalogLoader = (params: {
  agentId: string;
  getConfig: () => OpenClawConfig;
}) => Promise<ModelCatalogSnapshot | undefined>;

/**
 * Reads the same prepared catalog generation `sessions.create` validates against,
 * so a saved or inherited level is clamped with the child's real capabilities. An
 * unreadable catalog yields `undefined`: the caller then forwards no explicit
 * level instead of one it could not authorize.
 */
async function loadVisibleChildThinkingCatalog(params: {
  loadModelCatalog?: VisibleChildModelCatalogLoader;
  agentId: string;
  cfg: OpenClawConfig;
}): Promise<ModelCatalogSnapshot | undefined> {
  try {
    return (
      (await (params.loadModelCatalog ?? loadGatewayModelCatalogSnapshot)({
        agentId: params.agentId,
        getConfig: () => params.cfg,
      })) ?? undefined
    );
  } catch {
    return undefined;
  }
}

async function resolveVisibleChildThinkingLevel(params: {
  cfg: OpenClawConfig;
  targetAgentId: string;
  resolvedModel: string;
  level: ThinkLevel | undefined;
  loadModelCatalog?: VisibleChildModelCatalogLoader;
}): Promise<ThinkLevel | undefined> {
  const { cfg, targetAgentId, level } = params;
  if (!level) {
    return undefined;
  }
  const thinkingCatalog = await loadVisibleChildThinkingCatalog({
    loadModelCatalog: params.loadModelCatalog,
    agentId: targetAgentId,
    cfg,
  });
  if (!thinkingCatalog) {
    return undefined;
  }
  const { provider, model } = splitModelRef(params.resolvedModel);
  if (!provider || !model) {
    return undefined;
  }
  const pendingSessionKey = `agent:${targetAgentId}:dashboard:pending`;
  // Resolve the runtime once so row selection and level grading can never
  // disagree about which harness owns the child's turn.
  const agentRuntime = resolveEffectiveAgentRuntime({
    cfg,
    provider,
    modelId: model,
    agentId: targetAgentId,
    sessionKey: pendingSessionKey,
  });
  const profile = resolveSessionPatchThinkingProfile({
    catalog: thinkingCatalog,
    provider,
    model,
    agentRuntime,
  });
  return resolveSupportedThinkingLevelFromProfile(profile, level);
}

type VisibleRequesterPreferences = ReturnType<typeof resolveRequesterPreferences>;

/** Requester facts the host forwards to a visible spawn; public callers omit them. */
export type VisibleChildPlanOptions = {
  requesterThinkingLevel?: VisibleRequesterPreferences["thinkingLevel"];
  requesterThinkingExplicit?: boolean;
  requesterModel?: VisibleRequesterPreferences["model"];
  loadModelCatalog?: VisibleChildModelCatalogLoader;
};

/**
 * Resolves the visible child's model plan together with the thinking level it is
 * created with. Both answers read the same requester preferences and prepared
 * catalog, so they are resolved once here and forwarded by the caller.
 */
export async function resolveVisibleChildModelPlan(params: {
  cfg: OpenClawConfig;
  requesterAgentId: string;
  targetAgentId: string;
  requesterEntry: SessionEntry | undefined;
  modelOverride?: string;
  thinkingOverrideRaw?: string;
  workspaceDir?: string;
  options?: VisibleChildPlanOptions;
}) {
  const { cfg, requesterAgentId, targetAgentId, requesterEntry, options } = params;
  // Saved preferences carry the explicit-selection fact alongside the level, so
  // resolve them once: separate lookups make it easy to forward one without the other.
  let cachedPreferences: VisibleRequesterPreferences | undefined;
  const saved = () =>
    (cachedPreferences ??= resolveRequesterPreferences({ cfg, requesterAgentId, requesterEntry }));
  const modelPlan = await resolveSubagentModelAndThinkingPlan({
    cfg,
    targetAgentId,
    requesterAgentConfig: resolveAgentConfig(cfg, requesterAgentId),
    targetAgentConfig: resolveAgentConfig(cfg, targetAgentId),
    modelOverride: params.modelOverride,
    thinkingOverrideRaw: params.thinkingOverrideRaw,
    workspaceDir: params.workspaceDir,
    callerThinkingRaw: options?.requesterThinkingLevel ?? saved().thinkingLevel,
    // An automatic parent tier must not become the child's explicit saved
    // preference: hidden spawning forwards this provenance bit, and an
    // unselected child keeps its own model default.
    callerThinkingExplicit:
      options?.requesterThinkingLevel !== undefined
        ? options.requesterThinkingExplicit
        : saved().thinkingExplicit,
    inheritedModel:
      targetAgentId === requesterAgentId ? (options?.requesterModel ?? saved().model) : undefined,
  });
  if (modelPlan.status === "error") {
    return modelPlan;
  }
  if (params.thinkingOverrideRaw) {
    return { ...modelPlan, thinkingLevel: modelPlan.initialSessionPatch.thinkingLevel };
  }
  return {
    ...modelPlan,
    thinkingLevel: await resolveVisibleChildThinkingLevel({
      cfg,
      targetAgentId,
      resolvedModel: modelPlan.resolvedModel,
      level: modelPlan.initialSessionPatch.thinkingLevel,
      loadModelCatalog: options?.loadModelCatalog,
    }),
  };
}

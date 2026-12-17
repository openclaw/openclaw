import { AGENT_MODEL_CONFIG_KEYS } from "@openclaw/model-catalog-core/configured-model-refs";
import { asOptionalRecord as asMutableRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfigWithLegacyRoster } from "../../../config/legacy.roster.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { listMutableCodexRouteAgentEntries } from "./codex-route-agent-entries.js";
import {
  readAgentPrimaryModelRef,
  type LegacyCodexModelIdentity,
} from "./codex-route-model-ref.js";
import {
  recordCodexModelHit,
  rewriteModelConfigSlot,
  rewriteModelsMap,
  visitNonAgentModelSlots,
} from "./codex-route-model-slots.js";
import {
  ensureCodexRuntimePolicy,
  rewriteModelConfigSlotIfCanonicalCodexRuntime,
  rewriteStringModelSlotIfCanonicalCodexRuntime,
} from "./codex-route-runtime-policy.js";
import type { CodexRouteHit, ConfigRouteRepairResult, MutableRecord } from "./codex-route-types.js";

type AgentRouteRepairParams = {
  cfg: OpenClawConfigWithLegacyRoster;
  preRepairCfg: OpenClawConfigWithLegacyRoster;
  hits: CodexRouteHit[];
  agent: MutableRecord;
  path: string;
  agentId?: string;
  inheritedModelRef?: string;
  runtimePolicyChanges: string[];
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>;
  env?: NodeJS.ProcessEnv;
};

function rewriteModelPolicyAllowRefs(params: {
  hits: CodexRouteHit[];
  agent: MutableRecord;
  path: string;
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>;
}): void {
  const modelPolicy = asMutableRecord(params.agent.modelPolicy);
  if (!Array.isArray(modelPolicy?.allow)) {
    return;
  }
  modelPolicy.allow = modelPolicy.allow.map((entry, index) => {
    if (typeof entry !== "string") {
      return entry;
    }
    return (
      recordCodexModelHit({
        hits: params.hits,
        path: `${params.path}.modelPolicy.allow.${index}`,
        model: entry.trim(),
        blockedModelIdentities: params.blockedModelIdentities,
      }) ?? entry
    );
  });
}

function rewriteAgentModelRefs(
  params: Omit<AgentRouteRepairParams, "agent"> & { agent: MutableRecord | undefined },
): void {
  if (!params.agent) {
    return;
  }
  const context = { ...params, agent: params.agent };
  for (const key of AGENT_MODEL_CONFIG_KEYS) {
    const start = params.hits.length;
    const rewrite =
      key === "model" ? rewriteModelConfigSlot : rewriteModelConfigSlotIfCanonicalCodexRuntime;
    rewrite({
      ...context,
      container: params.agent,
      key,
      path: `${params.path}.${key}`,
    });
    if (key === "model") {
      preserveCodexRuntimePolicyForHits(context, start);
    }
  }
  rewriteStringModelSlotIfCanonicalCodexRuntime({
    ...context,
    container: asMutableRecord(params.agent.heartbeat),
    key: "model",
    path: `${params.path}.heartbeat.model`,
  });
  rewriteModelConfigSlotIfCanonicalCodexRuntime({
    ...context,
    container: asMutableRecord(params.agent.subagents),
    key: "model",
    path: `${params.path}.subagents.model`,
  });
  const mediaModels = asMutableRecord(params.agent.mediaModels);
  for (const key of ["image", "video", "music"] as const) {
    rewriteModelConfigSlot({
      ...context,
      container: mediaModels ?? {},
      key,
      path: `${params.path}.mediaModels.${key}`,
    });
  }
  const modelPolicyStart = params.hits.length;
  rewriteModelPolicyAllowRefs(context);
  preserveCodexRuntimePolicyForHits(context, modelPolicyStart);
  const modelsStart = params.hits.length;
  rewriteModelsMap({
    ...context,
    models: asMutableRecord(params.agent.models),
    path: `${params.path}.models`,
  });
  preserveCodexRuntimePolicyForHits(context, modelsStart);
}

export function rewriteConfigModelRefs(params: {
  cfg: OpenClawConfig;
  blockedModelIdentities?: ReadonlySet<LegacyCodexModelIdentity>;
  env?: NodeJS.ProcessEnv;
}): ConfigRouteRepairResult {
  const nextConfig = structuredClone(params.cfg);
  const hits: CodexRouteHit[] = [];
  const runtimePolicyChanges: string[] = [];
  const context = {
    ...params,
    cfg: nextConfig,
    preRepairCfg: params.cfg,
    hits,
    runtimePolicyChanges,
  };
  rewriteAgentModelRefs({
    ...context,
    agent: asMutableRecord(nextConfig.agents?.defaults),
    path: "agents.defaults",
  });
  const inheritedModelRef = readAgentPrimaryModelRef(nextConfig.agents?.defaults);
  for (const { agent, agentId, path } of listMutableCodexRouteAgentEntries(nextConfig)) {
    rewriteAgentModelRefs({ ...context, agent, path, agentId, inheritedModelRef });
  }
  visitNonAgentModelSlots(nextConfig, (slot) => {
    rewriteStringModelSlotIfCanonicalCodexRuntime({ ...params, cfg: nextConfig, hits, ...slot });
  });
  return {
    cfg: hits.length > 0 || runtimePolicyChanges.length > 0 ? nextConfig : params.cfg,
    changes: hits,
    runtimePolicyChanges,
  };
}

function preserveCodexRuntimePolicyForHits(
  params: AgentRouteRepairParams,
  fromIndex: number,
): void {
  for (const hit of params.hits.slice(fromIndex)) {
    ensureCodexRuntimePolicy({
      ...params,
      agentPath: params.path,
      modelRef: hit.canonicalModel,
      legacyModelRef: hit.model,
      changes: params.runtimePolicyChanges,
    });
  }
}

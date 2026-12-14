import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDefaultAgentRuntimeId, OPENCLAW_AGENT_RUNTIME_ID } from "./agent-runtime-id.js";
import { resolveAvailableAgentHarnessPolicy } from "./harness/availability.js";
import type { AgentRuntimePolicyScope } from "./model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "./model-selection.js";
import {
  resolvePersistedSessionRuntimeId,
  resolveSessionRuntimeOverrideForProvider,
} from "./session-runtime-compat.js";

type AgentRuntimeMetadata = {
  id: string;
  source: "implicit" | "model" | "provider" | "session" | "session-key";
};

type ModelAgentRuntimeMetadataParams = {
  cfg: OpenClawConfig;
  provider?: string;
  model?: string;
  sessionKey?: string;
  sessionEntry?: Parameters<typeof resolvePersistedSessionRuntimeId>[0];
  acpRuntime?: boolean;
  acpBackend?: string;
  agentHarnessRuntimeOverride?: string;
} & (
  | { agentId: string; agentScope?: never }
  | {
      agentId?: never;
      agentScope: Extract<AgentRuntimePolicyScope["agentScope"], { kind: "prepared" }>;
    }
);

export function resolveModelAgentRuntimeMetadata(
  params: ModelAgentRuntimeMetadataParams,
): AgentRuntimeMetadata {
  if (params.acpRuntime === true) {
    return { id: params.acpBackend || "acpx", source: "session-key" };
  }
  const persistedRuntimeId = resolvePersistedSessionRuntimeId(params.sessionEntry);
  if (persistedRuntimeId && !isDefaultAgentRuntimeId(persistedRuntimeId)) {
    return { id: persistedRuntimeId, source: "session" };
  }
  const agentId = params.agentScope ? params.agentScope.agentId : params.agentId;
  const resolvedModel =
    params.provider && params.model
      ? { provider: params.provider, model: params.model }
      : resolveDefaultModelForAgent({ cfg: params.cfg, agentId });
  if (!resolvedModel) {
    return { id: OPENCLAW_AGENT_RUNTIME_ID, source: "implicit" };
  }
  const policy = resolveAvailableAgentHarnessPolicy({
    ...params,
    mode: "projection",
    provider: resolvedModel.provider,
    modelId: resolvedModel.model,
    config: params.cfg,
    sessionKey: params.sessionKey,
    agentHarnessRuntimeOverride: params.agentHarnessRuntimeOverride,
  });
  return {
    id: policy.runtime,
    source: policy.runtimeSource ?? "implicit",
  };
}

export function resolveCurrentSessionAgentRuntimeMetadata(
  params: ModelAgentRuntimeMetadataParams,
): AgentRuntimeMetadata {
  if (params.acpRuntime) {
    return resolveModelAgentRuntimeMetadata(params);
  }
  const { sessionEntry, ...configuredParams } = params;
  const sessionRuntime = resolveSessionRuntimeOverrideForProvider({
    provider: params.provider,
    entry: sessionEntry,
    cfg: params.cfg,
  });
  if (!sessionRuntime) {
    return resolveModelAgentRuntimeMetadata(configuredParams);
  }
  const runtime = resolveModelAgentRuntimeMetadata({
    ...configuredParams,
    ...(sessionEntry?.modelSelectionLocked === true
      ? { sessionEntry }
      : { agentHarnessRuntimeOverride: sessionRuntime }),
  });
  return {
    id: runtime.id,
    source: sessionEntry?.modelSelectionLocked === true ? "session" : "session-key",
  };
}

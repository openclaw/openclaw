import {
  normalizeOptionalString,
  resolvePrimaryStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { resolveAgentConfig, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { AGENT_LANE_SUBAGENT } from "../agents/lanes.js";
import { parseModelRef } from "../agents/model-selection-normalize.js";
import { resolveConfiguredThinkingDefault } from "../agents/model-thinking-default.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import {
  normalizeMode,
  normalizeText,
  type ConfiguredAcpTarget,
} from "./persistent-bindings.types.js";
import {
  resolveAcpAgentPolicyError,
  resolveAcpDispatchPolicyError,
  resolveAcpExplicitTurnPolicyError,
} from "./policy.js";
import { getAcpRuntimeBackend, isAcpRuntimeBackendHealthy } from "./runtime/registry.js";

export function resolveRunnableConfiguredAcpTarget(
  cfg: OpenClawConfig,
  agentId: string,
  turn: {
    acpTurnSource?: "manual_spawn";
    lane?: string;
    sessionKey?: string;
    model?: string;
    provider?: string;
    sessionEntry?: SessionEntry;
  },
): ConfiguredAcpTarget | undefined {
  const entry = turn.sessionEntry;
  if (
    resolveAgentConfig(cfg, agentId)?.runtime?.type !== "acp" ||
    normalizeOptionalString(turn.model) ||
    normalizeOptionalString(turn.provider) ||
    entry?.modelOverride ||
    entry?.providerOverride ||
    entry?.agentRuntimeOverride ||
    entry?.lastSubmittedModel ||
    entry?.model ||
    entry?.modelProvider ||
    entry?.agentHarnessId ||
    normalizeOptionalString(turn.lane) === AGENT_LANE_SUBAGENT ||
    isSubagentSessionKey(turn.sessionKey)
  ) {
    return undefined;
  }
  const target = resolveConfiguredAcpAgentTarget(cfg, agentId);
  const turnPolicyError =
    turn.acpTurnSource === "manual_spawn"
      ? resolveAcpExplicitTurnPolicyError(cfg)
      : resolveAcpDispatchPolicyError(cfg);
  if (turnPolicyError || resolveAcpAgentPolicyError(cfg, target.acpAgentId ?? agentId)) {
    return undefined;
  }
  const backend = getAcpRuntimeBackend(target.backend ?? cfg.acp?.backend);
  return backend && isAcpRuntimeBackendHealthy(backend) ? target : undefined;
}

export function resolveConfiguredAcpAgentTarget(
  cfg: OpenClawConfig,
  agentId: string,
  overrides: { mode?: string; cwd?: string; backend?: string } = {},
): ConfiguredAcpTarget {
  const agent = resolveAgentConfig(cfg, agentId);
  const runtimeDefaults = agent?.runtime?.type === "acp" ? agent.runtime.acp : undefined;
  const model = resolvePrimaryStringValue(agent?.model);
  const modelRef = model ? parseModelRef(model, "") : null;
  return {
    agentId,
    acpAgentId: normalizeText(runtimeDefaults?.agent),
    mode: normalizeMode(overrides.mode ?? normalizeText(runtimeDefaults?.mode)),
    model,
    thinking:
      agent?.thinkingDefault ??
      (modelRef
        ? resolveConfiguredThinkingDefault({ cfg, ...modelRef })
        : cfg.agents?.defaults?.thinkingDefault),
    cwd:
      overrides.cwd ??
      normalizeText(runtimeDefaults?.cwd) ??
      (normalizeText(agent?.workspace) || normalizeText(cfg.agents?.defaults?.workspace)
        ? resolveAgentWorkspaceDir(cfg, agentId)
        : undefined),
    backend: overrides.backend ?? normalizeText(runtimeDefaults?.backend),
  };
}

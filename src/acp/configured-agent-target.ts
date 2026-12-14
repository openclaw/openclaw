import { resolvePrimaryStringValue } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentConfig, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { parseModelRef } from "../agents/model-selection-normalize.js";
import { resolveConfiguredThinkingDefault } from "../agents/model-thinking-default.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  normalizeMode,
  normalizeText,
  type ConfiguredAcpTarget,
} from "./persistent-bindings.types.js";

export function isConfiguredAcpAgent(cfg: OpenClawConfig, agentId: string): boolean {
  return resolveAgentConfig(cfg, agentId)?.runtime?.type === "acp";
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

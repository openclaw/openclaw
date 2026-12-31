import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ToolsConfig } from "../config/types.tools.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { resolveAgentConfig } from "./agent-scope-config.js";

export type ExecReviewerConfig = NonNullable<NonNullable<ToolsConfig["exec"]>["reviewer"]>;

export function resolveExecReviewerTimeoutMs(timeoutMs?: number) {
  return resolveTimerTimeoutMs(timeoutMs, 30_000, 1_000);
}

export function resolveExecReviewerDefaults(params: {
  defaults?: { config?: OpenClawConfig; reviewer?: ExecReviewerConfig; sessionKey?: string };
  agentId?: string;
}) {
  if (params.defaults?.reviewer) {
    return params.defaults.reviewer;
  }
  const cfg = params.defaults?.config;
  const agentId = params.agentId
    ? normalizeAgentId(params.agentId)
    : parseAgentSessionKey(params.defaults?.sessionKey)?.agentId;
  const agentExec = agentId && cfg ? resolveAgentConfig(cfg, agentId)?.tools?.exec : undefined;
  return agentExec?.reviewer ?? cfg?.tools?.exec?.reviewer;
}

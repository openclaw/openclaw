import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import { resolveCodeModeConfig } from "../../agents/code-mode-runtime.js";
import { participantCodeModeBlocker } from "../../agents/embedded-agent-runner/run/participation-tool-series.js";
import { resolveDefaultModelForAgent } from "../../agents/model-selection-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePluginCodeModeExecutor } from "../../plugins/code-mode-executor.js";
import { resolveAssistantIdentity } from "../assistant-identity.js";

type GuestCodeModeAgent = { agentId: string; agentName?: string } & (
  | { reason: "node_executor"; quickjsUnavailable?: string }
  | { reason: "quickjs_unavailable"; detail: string }
);

type RoleCodeModeReadiness = { ready: true } | { ready: false; agents: GuestCodeModeAgent[] };

export async function readRoleCodeModeReadiness(
  cfg: OpenClawConfig | undefined,
  agents: "*" | readonly string[],
): Promise<RoleCodeModeReadiness> {
  const roster = listAgentIds(cfg ?? {});
  const agentIds =
    agents === "*"
      ? roster
      : [...new Set(agents.map((agentId) => normalizeAgentId(agentId)))].filter((agentId) =>
          roster.includes(agentId),
        );
  let quickjsUnavailable: string | undefined | null = null;
  const blocked = agentIds.flatMap((agentId): GuestCodeModeAgent[] => {
    const ref = cfg ? resolveDefaultModelForAgent({ cfg, agentId }) : undefined;
    const model = ref ? { provider: ref.provider, modelId: ref.model } : undefined;
    if (resolveCodeModeConfig(cfg, agentId, model).enabled === false) {
      return [];
    }
    const blocker = participantCodeModeBlocker(cfg, agentId, model);
    if (!blocker) {
      return [];
    }
    if (blocker.reason === "quickjs_unavailable") {
      return [{ agentId, ...blocker }];
    }
    if (quickjsUnavailable === null) {
      try {
        resolvePluginCodeModeExecutor("quickjs", cfg);
        quickjsUnavailable = undefined;
      } catch (error) {
        quickjsUnavailable = error instanceof Error ? error.message : String(error);
      }
    }
    return [
      quickjsUnavailable === undefined
        ? { agentId, reason: "node_executor" }
        : { agentId, reason: "node_executor", quickjsUnavailable },
    ];
  });
  if (blocked.length === 0) {
    return { ready: true };
  }
  if (cfg) {
    await Promise.all(
      blocked.map(async (agent) => {
        const identity = await resolveAssistantIdentity({ cfg, agentId: agent.agentId });
        if (identity.nameSource !== "default") {
          agent.agentName = identity.name;
        }
      }),
    );
  }
  return { ready: false, agents: blocked };
}

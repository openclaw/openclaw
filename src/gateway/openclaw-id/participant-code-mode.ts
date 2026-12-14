import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import { resolveCodeModeConfig } from "../../agents/code-mode-runtime.js";
import {
  participantCodeModeBlocker,
  type ParticipantCodeModeBlocker,
} from "../../agents/embedded-agent-runner/run/participation-tool-series.js";
import { resolveDefaultModelForAgent } from "../../agents/model-selection-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

export type RoleCodeModeReadiness =
  | { ready: true }
  | { ready: false; agents: Array<{ agentId: string } & ParticipantCodeModeBlocker> };

export function readRoleCodeModeReadiness(
  cfg: OpenClawConfig | undefined,
  agents: "*" | readonly string[],
): RoleCodeModeReadiness {
  const roster = listAgentIds(cfg ?? {});
  const agentIds =
    agents === "*"
      ? roster
      : [...new Set(agents.map((agentId) => normalizeAgentId(agentId)))].filter((agentId) =>
          roster.includes(agentId),
        );
  const blocked = agentIds.flatMap((agentId) => {
    const ref = cfg ? resolveDefaultModelForAgent({ cfg, agentId }) : undefined;
    const model = ref ? { provider: ref.provider, modelId: ref.model } : undefined;
    if (resolveCodeModeConfig(cfg, agentId, model).enabled === false) {
      return [];
    }
    const blocker = participantCodeModeBlocker(cfg, agentId, model);
    return blocker ? [{ agentId, ...blocker }] : [];
  });
  return blocked.length > 0 ? { ready: false, agents: blocked } : { ready: true };
}

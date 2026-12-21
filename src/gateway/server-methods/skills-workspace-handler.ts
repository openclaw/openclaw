import { AgentSelectionRequiredError } from "../../agents/agent-scope-config.js";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope.js";
import { normalizeAgentIdSelectorStrict } from "../../routing/session-key.js";
import { invalidSessionRequest } from "../session-request-error.js";
import type { GatewayRequestContext } from "./types.js";

export function resolveSkillsAgentWorkspace(
  params: { agentId?: string },
  context: GatewayRequestContext,
) {
  const cfg = context.getRuntimeConfig();
  const selector =
    params.agentId === undefined ? undefined : normalizeAgentIdSelectorStrict(params.agentId);
  if (selector && !selector.ok) {
    return invalidSessionRequest(`unknown agent id "${params.agentId}"`);
  }
  let agentId: string;
  try {
    agentId = selector
      ? selector.value
      : resolveDefaultAgentId(cfg, {
          surface: "skills workspace",
          hint: "Pass agentId to select a configured agent.",
        });
  } catch (error) {
    if (!(error instanceof AgentSelectionRequiredError)) {
      throw error;
    }
    return invalidSessionRequest(error.message);
  }
  if (selector && !listAgentIds(cfg).includes(agentId)) {
    return invalidSessionRequest(`unknown agent id "${params.agentId}"`);
  }
  return {
    ok: true as const,
    cfg,
    agentId,
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
  };
}

export type ResolvedSkillsWorkspace = Extract<
  ReturnType<typeof resolveSkillsAgentWorkspace>,
  { ok: true }
>;

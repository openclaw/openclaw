import {
  ErrorCodes,
  errorShape,
  validateSkillsStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SkillLibrarySelection } from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { resolveNodeExecEligibilityAsync } from "../../agents/exec-defaults.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { prepareWorkspaceSkillStatus } from "../../skills/discovery/status.js";
import { ensureSkillsWatcher, refreshSkillsDiscovery } from "../../skills/runtime/refresh.js";
import { prepareRemoteSkillConnections } from "../../skills/runtime/remote-skills.js";
import { getRemoteSkillEligibility } from "../../skills/runtime/remote.js";
import { withSessionDiscoveryAccess } from "./session-discovery-access.js";
import {
  resolveSkillsAgentWorkspace,
  type ResolvedSkillsWorkspace,
} from "./skills-workspace-handler.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export async function buildRemoteAwareWorkspaceSkillStatus(
  resolved: ResolvedSkillsWorkspace,
  selections?: SkillLibrarySelection[],
  skillCardKey?: string,
) {
  await prepareRemoteSkillConnections();
  // Remote skill availability depends on the agent's executable-node surface,
  // not only the workspace contents, so status reports include live eligibility.
  const nodeSkills = await resolveNodeExecEligibilityAsync({
    cfg: resolved.cfg,
    agentId: resolved.agentId,
  });
  return prepareWorkspaceSkillStatus(resolved.workspaceDir, {
    librarySelections: selections,
    skillCardKey,
    config: resolved.cfg,
    agentId: resolved.agentId,
    eligibility: {
      nodeSkills,
      remote: getRemoteSkillEligibility({ advertiseExecNode: nodeSkills.canExec }),
    },
  });
}

export const handleSkillsStatus = defineValidatedGatewayHandler(
  "skills.status",
  validateSkillsStatusParams,
  async ({ params, respond, context, client, signal }) => {
    const agentId =
      params.agentId ??
      parseAgentSessionKey(params.sessionKey)?.agentId ??
      tryResolveAmbientOwnerAgentId(context.getRuntimeConfig());
    const resolved = resolveSkillsAgentWorkspace({ agentId }, context);
    if (!resolved.ok) {
      respond(false, undefined, resolved.error);
      return;
    }
    await withSessionDiscoveryAccess(
      {
        client,
        context,
        respond,
        signal,
        sessionKey: params.sessionKey,
        agentId: resolved.agentId,
        changedError: errorShape(ErrorCodes.INVALID_REQUEST, "Session changed; retry."),
      },
      async (entry) => {
        await ensureSkillsWatcher({
          workspaceDir: resolved.workspaceDir,
          config: resolved.cfg,
          agentId: resolved.agentId,
        });
        if (params.refresh === true) {
          await refreshSkillsDiscovery({ config: resolved.cfg });
        }
        const { report } = await buildRemoteAwareWorkspaceSkillStatus(
          resolved,
          entry?.skillLibrarySelections,
        );
        return params.projection === "names"
          ? { skills: report.skills.map(({ name }) => ({ name })) }
          : report;
      },
    );
  },
);

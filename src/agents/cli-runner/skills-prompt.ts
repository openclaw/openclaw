import { resolveSessionSkillExecutionWorkspace } from "../../skills/loading/workspace-skill-roots.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import type { SkillReadResources } from "../../skills/runtime/skill-read-index.js";
import type { SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import { resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import {
  findSkillUsageMatch,
  recordSkillUsed,
} from "../agent-tools.before-tool-call.diagnostics.js";
import { resolveRuntimeSkillsPrompt } from "../embedded-agent-runner/skills-prompt.js";
import { ensureSandboxWorkspaceForSession } from "../sandbox/context.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

export function recordCliMcpSkillRead(
  context: PreparedCliRunContext,
  call: { args: unknown; result?: unknown; correlationId?: string },
): void {
  const toolName = "read";
  const match = findSkillUsageMatch({
    toolName,
    toolParams: call.args,
    ctx: { cwd: context.cwd ?? context.workspaceDir, ...context.mcpSkillReadContext },
  });
  if (match) {
    recordSkillUsed({
      ctx: context.params,
      match,
      toolName,
      toolCallId: call.correlationId,
      result: call.result,
    });
  }
}

export async function resolveCliSkillsPrompt(params: {
  agentId: string;
  config: RunCliAgentParams["config"];
  sessionKey: string;
  run: Pick<RunCliAgentParams, "skillsSnapshot" | "sessionEntry">;
  workspaceDir: string;
  executionWorkspaceDir: string;
}): Promise<{
  prompt: string;
  usagePaths?: SkillUsagePath[];
  skillsSnapshot?: SkillSnapshot;
  skillReadResources?: SkillReadResources;
}> {
  const agentWorkspaceDir = resolveAgentWorkspaceDir(params.config ?? {}, params.agentId);
  const executionWorkspace = resolveSessionSkillExecutionWorkspace(
    params.run.sessionEntry,
    params.executionWorkspaceDir,
  );
  const skillsSnapshot =
    params.run.skillsSnapshot ??
    (
      await resolveReusableWorkspaceSkillSnapshot({
        workspaceDir: agentWorkspaceDir,
        ...executionWorkspace,
        config: params.config ?? {},
        agentId: params.agentId,
        watch: false,
      })
    ).snapshot;
  const sandboxWorkspace = await ensureSandboxWorkspaceForSession({
    skillsSnapshot,
    config: params.config,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    workspaceDir: params.workspaceDir,
  });
  return resolveRuntimeSkillsPrompt({
    sandbox: sandboxWorkspace ? { ...sandboxWorkspace, enabled: true } : undefined,
    skillsAnchorWorkspace: sandboxWorkspace?.workspaceDir ?? agentWorkspaceDir,
    skillsSnapshot,
    ...executionWorkspace,
    config: params.config,
    agentId: params.agentId,
  });
}

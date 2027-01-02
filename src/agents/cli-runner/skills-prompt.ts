import { mergeSkillFilters } from "../../auto-reply/reply/skill-filter.js";
import { resolveEffectiveAgentSkillFilter } from "../../skills/discovery/agent-filter.js";
import { resolveSessionSkillExecutionWorkspace } from "../../skills/loading/workspace-skill-roots.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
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
  call: { toolName: string; args: unknown; result?: unknown; correlationId?: string },
): void {
  const { toolName } = call;
  const match = findSkillUsageMatch({
    toolName,
    toolParams: call.args,
    result: call.result,
    ctx: {
      cwd: context.cwd ?? context.workspaceDir,
      skillsSnapshot: toolName === "skills_read" ? context.params.skillsSnapshot : undefined,
      ...context.mcpSkillReadContext,
    },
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

type CliSkillSource = {
  agentId: string;
  config: RunCliAgentParams["config"];
  run: Pick<RunCliAgentParams, "skillsSnapshot" | "sessionEntry">;
  executionWorkspaceDir: string;
};

export async function resolveCliSkillInputs(params: CliSkillSource) {
  const { sessionEntry } = params.run;
  const agentWorkspaceDir = resolveAgentWorkspaceDir(params.config ?? {}, params.agentId);
  const executionWorkspace = resolveSessionSkillExecutionWorkspace(
    sessionEntry,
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
        skillFilter: mergeSkillFilters(
          sessionEntry?.skillsSnapshot?.skillFilter,
          resolveEffectiveAgentSkillFilter(params.config, params.agentId),
        ),
        skillOverrides: sessionEntry?.toolOverrides?.skills,
        librarySelections: sessionEntry?.skillLibrarySelections,
        watch: false,
      })
    ).snapshot;
  return { agentWorkspaceDir, executionWorkspace, skillsSnapshot };
}

export async function resolveCliSkillsPrompt(
  params: CliSkillSource & { sessionKey: string; workspaceDir: string },
): Promise<{ prompt: string; usagePaths?: SkillUsagePath[]; skillsSnapshot?: SkillSnapshot }> {
  const { agentWorkspaceDir, executionWorkspace, skillsSnapshot } =
    await resolveCliSkillInputs(params);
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

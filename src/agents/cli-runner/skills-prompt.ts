import { resolveSessionSkillExecutionWorkspace } from "../../skills/loading/workspace-skill-roots.js";
import { hydratePersistedSkillsSnapshot } from "../../skills/runtime/persisted-snapshot.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import type { SkillSnapshot, SkillUsagePath } from "../../skills/types.js";
import { resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import {
  findSkillUsageMatch,
  recordSkillUsed,
} from "../agent-tools.before-tool-call.diagnostics.js";
import { resolveRuntimeSkillsPrompt } from "../embedded-agent-runner/skills-prompt.js";
import type { InstalledSkill } from "../installed-skill-catalog.js";
import { prepareInstalledSkillCatalog } from "../installed-skill-runtime.js";
import { ensureSandboxWorkspaceForSession } from "../sandbox/context.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

/** Credits a completed `read` of a skill file or `skills_read` of a skill name as skill use. */
export function recordCliMcpSkillRead(
  context: PreparedCliRunContext,
  call: { toolName: string; args: unknown; result?: unknown; correlationId?: string },
): void {
  const { toolName } = call;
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

type CliSkillsParams = {
  agentId: string;
  config: RunCliAgentParams["config"];
  sessionKey: string;
  run: Pick<RunCliAgentParams, "skillsSnapshot" | "sessionEntry">;
  workspaceDir: string;
  executionWorkspaceDir: string;
};

/** The turn's skill snapshot and placement, resolved once for its prompt and skill tools. */
export type CliSkillsSource = Awaited<ReturnType<typeof resolveCliSkillsSource>>;

export async function resolveCliSkillsSource(params: CliSkillsParams) {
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
  return { agentWorkspaceDir, executionWorkspace, skillsSnapshot, sandboxWorkspace };
}

export async function resolveCliSkillsPrompt(
  params: CliSkillsParams,
  source?: CliSkillsSource,
): Promise<{ prompt: string; usagePaths?: SkillUsagePath[]; skillsSnapshot?: SkillSnapshot }> {
  const { agentWorkspaceDir, executionWorkspace, skillsSnapshot, sandboxWorkspace } =
    source ?? (await resolveCliSkillsSource(params));
  return resolveRuntimeSkillsPrompt({
    sandbox: sandboxWorkspace ? { ...sandboxWorkspace, enabled: true } : undefined,
    skillsAnchorWorkspace: sandboxWorkspace?.workspaceDir ?? agentWorkspaceDir,
    skillsSnapshot,
    ...executionWorkspace,
    config: params.config,
    agentId: params.agentId,
  });
}

/**
 * The installed-skill catalog behind `skills_read` and `skills_search`, prepared from the
 * turn's prompt snapshot as the embedded runtime prepares it. Sandboxed sessions keep
 * path-based loading of their materialized skill copies.
 */
export async function resolveCliInstalledSkills(
  params: Pick<CliSkillsParams, "agentId" | "config">,
  source: CliSkillsSource,
): Promise<{ snapshot?: SkillSnapshot; installedSkills: InstalledSkill[] }> {
  if (source.sandboxWorkspace) {
    return { installedSkills: [] };
  }
  // A turn that carries a stored session snapshot gets the same catalog as one with a fresh
  // snapshot, so every turn of a chat offers the same tools next to the same Skills section.
  const snapshot = await hydratePersistedSkillsSnapshot({
    snapshot: source.skillsSnapshot,
    workspaceDir: source.agentWorkspaceDir,
    config: params.config ?? {},
    agentId: params.agentId,
  });
  return {
    snapshot,
    installedSkills: prepareInstalledSkillCatalog({
      snapshot,
      workspaceDir: source.agentWorkspaceDir,
    }),
  };
}

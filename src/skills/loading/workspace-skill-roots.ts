import path from "node:path";
import { isWorkspaceProjectId } from "../../projects/workspace-project-id.js";

export type ExecutionSkillWorkspace = {
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
};

type WorkspaceSkillRoots = ExecutionSkillWorkspace & { agentWorkspaceDir: string };

export type SessionSkillRootFacts = {
  worktree?: { canonicalWorkspaceDir?: string };
  spawnedCwd?: string;
  projectId?: string;
};

export function resolveSessionSkillExecutionWorkspace(
  session: SessionSkillRootFacts | undefined,
  executionWorkspaceDir: string | undefined,
): ExecutionSkillWorkspace {
  const canonicalWorkspaceDir = session?.worktree?.canonicalWorkspaceDir;
  if (canonicalWorkspaceDir) {
    return { executionWorkspaceDir: canonicalWorkspaceDir, executionWorkspaceFileHost: "gateway" };
  }
  const gatewayProjectRoot =
    session?.projectId &&
    !isWorkspaceProjectId(session.projectId) &&
    session.spawnedCwd &&
    executionWorkspaceDir === session.spawnedCwd;
  return gatewayProjectRoot
    ? { executionWorkspaceDir, executionWorkspaceFileHost: "gateway" }
    : { executionWorkspaceDir };
}

export function normalizeWorkspaceSkillRoots(roots: WorkspaceSkillRoots): WorkspaceSkillRoots {
  const agentWorkspaceDir = path.resolve(roots.agentWorkspaceDir);
  const executionWorkspaceDir = roots.executionWorkspaceDir
    ? path.resolve(roots.executionWorkspaceDir)
    : undefined;
  return executionWorkspaceDir &&
    (executionWorkspaceDir !== agentWorkspaceDir || roots.executionWorkspaceFileHost)
    ? {
        agentWorkspaceDir,
        executionWorkspaceDir,
        ...(roots.executionWorkspaceFileHost
          ? { executionWorkspaceFileHost: roots.executionWorkspaceFileHost }
          : {}),
      }
    : { agentWorkspaceDir };
}

export function resolveWorkspaceSkillDirectories(workspaceDir: string, workspaceOnly = false) {
  const workspace = {
    dir: path.resolve(workspaceDir, "skills"),
    source: "openclaw-workspace",
  };
  return workspaceOnly
    ? [workspace]
    : [
        { dir: path.resolve(workspaceDir, ".agents", "skills"), source: "agents-skills-project" },
        workspace,
      ];
}

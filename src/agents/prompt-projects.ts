import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { prepareEmbeddedSessionActiveProjectKeys } from "./embedded-agent-runner/session-prompt-state.js";
import { resolveProjectKey } from "./project-memory-scope.js";
import { resolveSystemPromptRepoRoot } from "./system-prompt-params.js";
import { captureAgentWorkspaceReadiness } from "./workspace-readiness.js";

const turnRepoRoots = new AsyncLocalStorage<Map<string, Promise<string | undefined>>>();

export function withAgentPromptProjects<T>(run: () => Promise<T>): Promise<T> {
  return turnRepoRoots.run(new Map(), run);
}

export function prepareAgentPromptRepoRoot(
  params: Parameters<typeof resolveSystemPromptRepoRoot>[0] & { sessionId?: string },
) {
  const roots = turnRepoRoots.getStore();
  const key = JSON.stringify([
    params.sessionId,
    ...[params.config?.agents?.defaults?.repoRoot, params.workspaceDir, params.cwd].map((dir) =>
      dir?.trim() ? path.resolve(dir.trim()) : null,
    ),
  ]);
  const pending = roots?.get(key) ?? resolveSystemPromptRepoRoot(params);
  roots?.set(key, pending);
  return pending;
}

export async function prepareAgentPromptProjects(
  params: Parameters<typeof prepareAgentPromptRepoRoot>[0] & {
    sessionId: string;
    sessionKey?: string;
  },
) {
  const preview = captureAgentWorkspaceReadiness(params.sessionKey)?.preview;
  const project =
    preview &&
    !preview.disposed &&
    !params.config?.agents?.defaults?.repoRoot?.trim() &&
    (params.workspaceDir ?? params.cwd) === preview.directory
      ? preview
      : undefined;
  const repoRoot = project?.directory ?? (await prepareAgentPromptRepoRoot(params)) ?? null;
  const projectKey = project?.projectKey ?? (repoRoot ? await resolveProjectKey(repoRoot) : null);
  return {
    repoRoot,
    projectKey,
    activeProjectKeys: prepareEmbeddedSessionActiveProjectKeys(params.sessionId, projectKey),
  };
}

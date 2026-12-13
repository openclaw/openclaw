import {
  isLocalSandboxWorkspaceBackend,
  resolveSandboxConfigForAgent,
} from "../agents/sandbox/config.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listProjectRegistry } from "../projects/project-registry.js";
import { filterProjectsForRequester, type ProjectRequester } from "./project-access.js";

export function describeProjectMoveSandboxBackend(backend: string): string | undefined {
  return isLocalSandboxWorkspaceBackend(backend)
    ? undefined
    : "Moving a sandboxed conversation to a project requires Docker or Podman.";
}

export function describeSessionProjectSandboxBlocker(
  cfg: OpenClawConfig,
  session: { agentId: string; sessionKey: string },
  entry: InternalSessionEntry,
): string | undefined {
  const runtime = resolvePreparedSandboxRuntimeStatus({
    cfg,
    ...session,
    preparedSessionEntry: entry,
  });
  if (runtime.sandboxed) {
    return describeProjectMoveSandboxBackend(
      resolveSandboxConfigForAgent(cfg, runtime.agentId).backend,
    );
  }
  return undefined;
}

/** Registered projects this requester may move a conversation into. */
export async function listSessionProjects(cfg: OpenClawConfig, requester: ProjectRequester) {
  // An unbound conversation already works in its agent workspace.
  const registered = (await listProjectRegistry(cfg)).filter(
    (project) => project.source !== "workspace",
  );
  const projects = await filterProjectsForRequester(cfg, registered, requester);
  return projects.map(({ id, displayName, originUrl }) =>
    originUrl ? { id, name: displayName, originUrl } : { id, name: displayName },
  );
}

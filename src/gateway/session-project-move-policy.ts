import {
  isLocalSandboxWorkspaceBackend,
  resolveSandboxConfigForAgent,
} from "../agents/sandbox/config.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listProjectRegistry } from "../projects/project-registry.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { filterProjectsForRequester, type ProjectRequester } from "./project-access.js";

export function describeProjectMoveSandboxBackend(backend: string): string | undefined {
  return isLocalSandboxWorkspaceBackend(backend)
    ? undefined
    : "Moving a sandboxed conversation to a project requires Docker or Podman.";
}

/** Switching removes a checkout, which directly is an admin action. */
export function describeProjectSwitchRequesterBlocker(
  requester: ProjectRequester,
): string | undefined {
  return requester.kind === "internal" || requester.scopes.includes(ADMIN_SCOPE)
    ? undefined
    : "Only an admin can switch a conversation between projects.";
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

export async function listSessionProjects(cfg: OpenClawConfig, requester: ProjectRequester) {
  const registered = (await listProjectRegistry(cfg)).filter(
    (project) => project.source !== "workspace",
  );
  const projects = await filterProjectsForRequester(cfg, registered, requester);
  return projects.map(({ id, displayName, originUrl }) =>
    originUrl ? { id, name: displayName, originUrl } : { id, name: displayName },
  );
}

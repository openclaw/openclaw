import path from "node:path";
import type { OpenClawConfig } from "../../../config/types.js";
import { getAgentScopedMediaLocalRoots } from "../../../media/local-roots.js";
import type { SandboxContext } from "../../sandbox/types.js";

type PromptMediaLocalRootsParams = {
  config: OpenClawConfig | undefined;
  agentId: string;
  sessionWorkspaceDir: string;
  sandbox?: Pick<SandboxContext, "enabled"> | null;
};

function resolvePromptMediaLocalRoots(params: PromptMediaLocalRootsParams): readonly string[] {
  const roots = getAgentScopedMediaLocalRoots(params.config ?? {}, params.agentId);
  if (params.sandbox?.enabled) {
    return roots;
  }
  const sessionRoot = path.resolve(params.sessionWorkspaceDir);
  return roots.includes(sessionRoot) ? roots : [...roots, sessionRoot];
}

/**
 * Host roots for full-access prompt and history media reads, resolved on first use and then
 * reused by the returned getter (only a host read needs them).
 *
 * Keeps the agent-scoped roots and adds only the active session's own workspace, so a session
 * running in a worktree re-reads media staged there on later turns. Established agent-workspace
 * media stays readable, as with Full Access in the gateway's assistant media policy. Passing the
 * workspace as the scoped-roots session argument would instead drop the shared workspace, which
 * is the sandboxed-session contract.
 *
 * A sandbox-enabled session gets the agent-scoped roots unchanged: its reads go through the
 * sandbox bridge, and without a bridge its sandbox directory stays outside the host allowlist.
 */
export function lazyPromptMediaLocalRoots(
  params: PromptMediaLocalRootsParams,
): () => readonly string[] {
  let roots: readonly string[] | undefined;
  return () => (roots ??= resolvePromptMediaLocalRoots(params));
}

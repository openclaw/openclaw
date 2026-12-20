import type { AuthProfileStore } from "../auth-profiles/types.js";

export function agentHarnessBuildsOpenClawTools(harnessId: string): boolean {
  return harnessId === "codex" || harnessId === "copilot";
}

export function agentHarnessExposesOpenClawTools(harnessId: string): boolean {
  return harnessId === "openclaw" || agentHarnessBuildsOpenClawTools(harnessId);
}

/**
 * Supply the agent's full auth profile store for OpenClaw tool execution on
 * harnesses that either construct OpenClaw tools in-plugin (`codex`, `copilot`)
 * or own their model transport and invoke OpenClaw tools through host-owned
 * `hostCapabilities.openToolLoopback` (external ACP harnesses).
 */
export function resolveDispatchToolAuthProfileStore(params: {
  harnessId: string;
  pluginHarnessOwnsTransport: boolean;
  attemptAuthProfileStore: AuthProfileStore;
}): AuthProfileStore | undefined {
  if (
    agentHarnessBuildsOpenClawTools(params.harnessId) ||
    (params.pluginHarnessOwnsTransport && params.harnessId !== "openclaw")
  ) {
    return params.attemptAuthProfileStore;
  }
  return undefined;
}

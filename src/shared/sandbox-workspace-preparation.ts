export type SandboxWorkspacePreparation = {
  state: "pending" | "running" | "blocked" | "completed";
  completed: number;
  remaining: number;
  operation?: string;
  warnings: string[];
};

export const SANDBOX_WORKSPACE_PREPARATION_STEP = "sandbox-workspaces";
export const SANDBOX_WORKSPACE_PREPARATION_NOTICE =
  "OpenClaw is preparing shared workspaces to keep shared and private files separate. You can continue using OpenClaw while it finishes.";
export const SANDBOX_WORKSPACE_RECOVERY_NOTICE =
  "Shared workspaces are ready. Some files remain in their previous location.";

export function formatSandboxWorkspacePreparation(status: SandboxWorkspacePreparation): string {
  const counts = `${status.completed} ready, ${status.remaining} remaining`;
  const summary =
    status.state === "completed"
      ? `${status.warnings.length ? SANDBOX_WORKSPACE_RECOVERY_NOTICE : "Shared workspaces are ready."} ${status.completed} prepared.`
      : status.state === "blocked"
        ? `Some shared workspaces need attention. ${counts}.`
        : status.state === "running"
          ? `Preparing shared workspaces. ${counts}.`
          : `Waiting to prepare shared workspaces. ${counts}.`;
  return [
    summary,
    status.operation,
    ...status.warnings,
    ...(status.state === "blocked"
      ? ["After resolving the issue, run openclaw doctor --fix to retry."]
      : []),
  ]
    .filter(Boolean)
    .join("\n");
}

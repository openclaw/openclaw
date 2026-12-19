export type SandboxWorkspacePreparation = {
  state: "pending" | "running" | "blocked" | "completed";
  completed: number;
  remaining: number;
  operation?: string;
  warnings: string[];
};

export const SANDBOX_WORKSPACE_PREPARATION_STEP = "sandbox-workspaces";
export const SANDBOX_WORKSPACE_PREPARATION_NOTICE =
  "Preparing shared sandbox workspaces. Existing files will move to their new location without being copied. Affected old containers will be retained for recovery. You can continue using OpenClaw.";

export function formatSandboxWorkspacePreparation(status: SandboxWorkspacePreparation): string {
  const counts = `${status.completed} completed, ${status.remaining} remaining`;
  const state =
    status.state === "completed"
      ? "Shared sandbox workspace preparation completed"
      : status.state === "blocked"
        ? "Shared sandbox workspace preparation needs attention"
        : status.state === "running"
          ? "Shared sandbox workspace preparation is running"
          : "Shared sandbox workspace preparation is pending";
  return [
    `${state}: ${counts}.`,
    status.operation,
    ...status.warnings,
    ...(status.state === "blocked" ? ["Run openclaw doctor --fix to retry."] : []),
  ]
    .filter(Boolean)
    .join("\n");
}

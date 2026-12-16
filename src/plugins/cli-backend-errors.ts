export class CliBackendAuthProfilePreparationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "CliBackendAuthProfilePreparationError";
  }
}

const worktreeRefusalMessages = {
  "permission-denied":
    "This task does not have permission to create worktrees. Start a task with file-write access and worktree permission.",
  "repository-denied":
    "This repository is outside this task’s worktree permission. Start a task in an authorized repository.",
  "repository-unavailable":
    "This source-only worktree needs Git objects or metadata that are unavailable locally. Fetch or repair the clone through an authorized Git action, then retry.",
  "repository-empty": "This Git checkout has no commits. Create an initial commit, then retry.",
  "repository-required": "This workspace is not a Git checkout. Start a task in a Git checkout.",
  "worker-required":
    "This worktree request belongs on the selected worker. Use that worker’s worktree action.",
  "workspace-unavailable":
    "This task cannot bind tools to an isolated host workspace. Use OpenClaw’s managed worktree action.",
  "workspace-denied":
    "This tool call is outside its worktree or the task’s allowed workspaces. Start a task in that workspace.",
  "invalid-request": "Native worktree needs a valid repository and a nonempty name.",
  "inactive-run": "This worktree request needs an active OpenClaw task. Start a new turn.",
  "checkout-changed": "The worktree’s repository changed. Start a new child task.",
  "checkout-retired": "Native worktree was handed back to OpenClaw. Start a new child task.",
  "cleanup-denied":
    "Native worktree removal is outside this task. Use the owning worktree’s cleanup action.",
} as const;

export type CliBackendWorktreeRefusalReason = keyof typeof worktreeRefusalMessages;

export class CliBackendWorktreeRefusalError extends Error {
  constructor(
    readonly reason: CliBackendWorktreeRefusalReason,
    options?: ErrorOptions,
  ) {
    super(worktreeRefusalMessages[reason], options);
    this.name = "CliBackendWorktreeRefusalError";
  }
}

export const WORKTREE_SOURCE_INSPECTION_TIMEOUT_MS = 30_000;

export const worktreeSourceFailures = {
  inspectionTimeout: {
    title: `OpenClaw timed out checking the worktree source after ${WORKTREE_SOURCE_INSPECTION_TIMEOUT_MS / 1_000} seconds.`,
    description: "Wait for disk activity to settle, then retry.",
    recoveries: ["retry"],
  },
  unavailableMetadata: {
    title: "Managed worktree source Git storage cannot be inspected safely.",
    description: "Repair its Git metadata before retrying.",
    recoveries: ["retry"],
  },
} as const;

export type PendingSessionWorktree = {
  workspace?: string;
  source?: { kind: "project" | "worktree"; id: string };
  name?: string;
  baseRef?: string;
  baseCommit?: string;
  titleSource: string;
};

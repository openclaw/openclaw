import { sha256Hex } from "@openclaw/normalization-core/node-crypto";

export type PendingSessionWorktree = {
  workspace?: string;
  source?: { kind: "project" | "worktree"; id: string };
  name?: string;
  baseRef?: string;
  baseCommit?: string;
  titleSource: string;
  setupConsent?: string;
};

type SetupEntry = {
  sessionId: string;
  lifecycleRevision?: string;
  projectId?: string;
  pendingProjectGitUrl?: string;
};

export function sessionWorktreeSetupConsent(
  source: string | undefined,
  entry: SetupEntry,
  intent: PendingSessionWorktree,
): string | undefined {
  if (!source || !entry.sessionId || !entry.lifecycleRevision) {
    return undefined;
  }
  return sha256Hex(
    JSON.stringify([
      source,
      entry.sessionId,
      entry.lifecycleRevision,
      entry.projectId,
      entry.pendingProjectGitUrl,
      intent.workspace,
      intent.source?.kind,
      intent.source?.id,
      intent.name,
      intent.baseRef,
      intent.baseCommit,
      intent.titleSource,
    ]),
  );
}

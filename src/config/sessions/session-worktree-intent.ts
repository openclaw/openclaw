import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";

export type PendingSessionWorktree = {
  workspace?: string;
  source?: { kind: "project" | "worktree"; id: string };
  name?: string;
  baseRef?: string;
  baseCommit?: string;
  titleSource: string;
  setupConsent?: string;
};

type SetupTarget = {
  agentId: string;
  sessionKey: string;
  storePath: string;
};

type SetupEntry = {
  sessionId: string;
  lifecycleRevision?: string;
  projectId?: string;
  pendingProjectGitUrl?: string;
};

export function sessionWorktreeSetupConsent(
  source: string | undefined,
  target: SetupTarget,
  entry: SetupEntry,
  intent: PendingSessionWorktree,
): string | undefined {
  if (!source || !entry.sessionId || !entry.lifecycleRevision) {
    return undefined;
  }
  return sha256Hex(
    JSON.stringify([
      source,
      target.agentId,
      target.sessionKey,
      resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).path,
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

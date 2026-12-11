import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { deferOpenClawAgentPostCommitPublication } from "../../state/openclaw-agent-db.js";
import {
  assertLifecycleTargetSnapshotUnchanged,
  sqliteSessionEntriesEqual,
} from "./session-accessor.sqlite-entry-equality.js";
import {
  readLifecycleTargetSnapshot,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import { appendSessionResetBoundary } from "./session-accessor.sqlite-reset-boundary.js";
import { commitSessionCreationReceipt } from "./session-creation-receipts.js";
import { clearSessionParticipantToolGrants } from "./session-participant-tool-grants.js";
import { clearSessionPublicShare, resolveSessionPublicShare } from "./session-public-share.js";
import type { SessionResetCommit } from "./session-reset.types.js";

/** Durable executor and retained native incognito/maintenance resets share this transaction. */
export function applySessionResetInDatabase(
  database: OpenClawAgentDatabase,
  input: SessionResetCommit,
  projection?: Parameters<typeof appendSessionResetBoundary>[4],
) {
  const snapshot = readLifecycleTargetSnapshot(database, input.target);
  assertLifecycleTargetSnapshotUnchanged(input.prepared, snapshot, "reset");
  const current = snapshot[0];
  const replaced = !sqliteSessionEntriesEqual(current?.entry, input.nextEntry);
  const progressCardReset = Boolean(
    input.resetBoundary &&
    current?.entry.sessionId &&
    replaced &&
    appendSessionResetBoundary(
      database,
      {
        agentId: input.agentId,
        path: database.path,
        sessionKey: current.sessionKey,
        sessionId: current.entry.sessionId,
      },
      current.entry,
      input.resetBoundary,
      projection,
    ),
  );
  // Manual resets keep the transcript id but end its publication and participant tool grants.
  const clearPublication = replaced && input.resetBoundary?.context === "clear";
  const nextEntry = clearPublication
    ? clearSessionParticipantToolGrants(clearSessionPublicShare(input.nextEntry))
    : input.nextEntry;
  const written = writeSessionEntry(database, input.target.canonicalKey, nextEntry, {
    previousEntry: current?.entry ?? null,
  });
  const publicShareRevoked = clearPublication && Boolean(resolveSessionPublicShare(current?.entry));
  if (publicShareRevoked) {
    deferOpenClawAgentPostCommitPublication(database, () => {
      emitSessionLifecycleEvent({
        agentId: input.agentId,
        sessionKey: input.target.canonicalKey,
        reason: "sharing",
      });
    });
  }
  if (input.creationOperation) {
    commitSessionCreationReceipt(
      database,
      input.creationOperation,
      input.target.canonicalKey,
      written,
    );
  }
  return { current, nextEntry, written, progressCardReset, publicShareRevoked };
}

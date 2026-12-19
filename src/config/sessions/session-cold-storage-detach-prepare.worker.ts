import path from "node:path";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import {
  readReferencedSessionIds,
  readSessionGenerationIdsForKeys,
} from "./session-accessor.sqlite-references.js";
import {
  sessionDetachmentHasAdmission,
  type SessionDetachmentCandidate,
} from "./session-cold-storage-selection.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";

export function prepareArchivedSessionDetachment(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  storePath: string,
  candidate: SessionDetachmentCandidate,
  admissionIdentities: readonly string[] = [],
  checkReferences = true,
  assertCurrent?: () => void,
) {
  const sessionKey = candidate.session_key;
  const selected = readExactSessionEntryRow(database, sessionKey);
  const entry = selected?.entry;
  if (
    !entry ||
    entry.sessionId !== candidate.current_session_id ||
    entry.archivedAt !== candidate.archived_at ||
    entry.pinnedAt ||
    entry.resumeAfterRestart ||
    entry.pendingFinalDelivery?.kind === "transport-only" ||
    entry.modelSelectionLocked ||
    entry.acpSessionBinding ||
    entry.pendingTranscriptRepair?.length ||
    entry.incognito ||
    entry.worktree ||
    entry.repositoryWorkspaceId
  ) {
    return undefined;
  }
  let lastActivityAt = Math.max(
    entry.updatedAt,
    entry.lastActivityAt ?? 0,
    entry.lastInteractionAt ?? 0,
  );
  if (lastActivityAt > candidate.cutoff) {
    return undefined;
  }
  const keys = new Set([sessionKey]);
  const sessionIds = readSessionGenerationIdsForKeys(database, keys, {
    exactStoredKeys: true,
  }).toSorted();
  if (
    !sessionIds.includes(entry.sessionId) ||
    sessionIds.length !== candidate.sessionIds.length ||
    sessionIds.some((id, index) => id !== candidate.sessionIds[index]) ||
    sessionDetachmentHasAdmission(candidate, admissionIdentities)
  ) {
    return undefined;
  }
  if (
    typeof readOpenClawAgentDatabaseIdentity(database).identity !== "string" ||
    (checkReferences &&
      readReferencedSessionIds(database, keys, sessionIds, undefined, assertCurrent).size > 0)
  ) {
    return undefined;
  }
  const artifactDirectory = resolveSessionArtifactDirectory(storePath);
  const archiveDirectory = path.join(artifactDirectory, "cold");
  const snapshots = [];
  const windows = [];
  for (const sessionId of sessionIds) {
    assertCurrent?.();
    const archive = readSessionColdTranscript(database.db, sessionId);
    if (archive?.storage !== "file" || archive.archived_at > candidate.cutoff) {
      return undefined;
    }
    const snapshot = readSessionStateDeleteSnapshot(database.db, sessionId, archive);
    if (
      snapshot.generation !== archive.generation ||
      (snapshot.lastSeq ?? 0) > archive.last_seq ||
      snapshot.trajectoryLastSeq !== null ||
      snapshot.trajectoryLogRevision !== undefined ||
      snapshot.acpParentStreamEventCount > 0
    ) {
      return undefined;
    }
    lastActivityAt = Math.max(
      lastActivityAt,
      snapshot.sessionUpdatedAt ?? 0,
      snapshot.transcriptUpdatedAt ?? 0,
    );
    if (lastActivityAt > candidate.cutoff) {
      return undefined;
    }
    snapshots.push(snapshot);
    windows.push(archive);
  }
  return {
    entry,
    row: selected.row,
    sessionKey,
    lastActivityAt,
    windows,
    archiveDirectory,
    snapshots,
  };
}

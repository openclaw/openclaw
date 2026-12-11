import path from "node:path";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { planSessionStateDeleteIfUnreferenced } from "./session-accessor.sqlite-delete-snapshot.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import {
  readReferencedSessionIds,
  readSessionGenerationIdsForKeys,
} from "./session-accessor.sqlite-references.js";
import { readSessionColdChunks } from "./session-cold-storage-chunks.js";
import type { SessionDetachmentCandidate } from "./session-cold-storage-selection.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { collectSessionAdmissionReferences } from "./session-history-eviction-candidates.js";

export function prepareArchivedSessionDetachment(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  storePath: string,
  candidate: SessionDetachmentCandidate,
  admissionIdentities: readonly string[],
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
  const protectedIds = collectSessionAdmissionReferences({
    database,
    admissionIdentities: [...admissionIdentities],
  });
  const referencedIds = readReferencedSessionIds(database, keys, sessionIds);
  if (
    !sessionIds.includes(entry.sessionId) ||
    sessionIds.some((id) => protectedIds.has(id) || referencedIds.has(id))
  ) {
    return undefined;
  }
  const artifactDirectory = resolveSessionArtifactDirectory(storePath);
  const archiveDirectory = path.join(artifactDirectory, "cold");
  const plans = [];
  const windows = [];
  for (const sessionId of sessionIds) {
    const archive = readSessionColdTranscript(database.db, sessionId);
    if (archive?.storage !== "file" || archive.archived_at > candidate.cutoff) {
      return undefined;
    }
    const plan = planSessionStateDeleteIfUnreferenced({
      database,
      sessionId,
      archiveDirectory,
      referencedSessionIds: referencedIds,
      archiveTranscript: false,
      reclaimCold: true,
    });
    if (
      !plan ||
      plan.snapshot.generation !== archive.generation ||
      (plan.snapshot.lastSeq ?? 0) > archive.last_seq ||
      plan.snapshot.trajectoryLastSeq !== null ||
      plan.snapshot.acpParentStreamEventCount > 0
    ) {
      return undefined;
    }
    lastActivityAt = Math.max(
      lastActivityAt,
      plan.snapshot.sessionUpdatedAt ?? 0,
      plan.snapshot.transcriptUpdatedAt ?? 0,
    );
    if (lastActivityAt > candidate.cutoff) {
      return undefined;
    }
    const chunks = readSessionColdChunks(database.db, archive);
    plans.push({ ...plan, archive: null, archivedTranscript: null });
    windows.push({ archive, chunks });
  }
  return {
    entry,
    sessionKey,
    lastActivityAt,
    windows,
    archiveDirectory,
    plans,
    protectedIds,
    keys,
  };
}

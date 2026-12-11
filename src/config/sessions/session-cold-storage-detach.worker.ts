import path from "node:path";
import { requireDirectorySync, syncDirectorySync } from "../../infra/directory-durability.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import {
  hashSessionArchiveBytes,
  publishEncodedSessionTranscriptArchive,
} from "./session-accessor.sqlite-archive-artifact.js";
import { planSessionStateDeleteIfUnreferenced } from "./session-accessor.sqlite-delete-snapshot.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import { deleteSessionEntryRows } from "./session-accessor.sqlite-entry-store.js";
import { deleteMaterializedSessionStatePlans } from "./session-accessor.sqlite-lifecycle-state.js";
import {
  readReferencedSessionIds,
  readSessionGenerationIdsForKeys,
} from "./session-accessor.sqlite-references.js";
import {
  readSessionColdChunks,
  readVerifiedSessionColdChunk,
} from "./session-cold-storage-chunks.js";
import {
  decodeSessionColdRecords,
  verifyPublishedSessionColdArchive,
} from "./session-cold-storage-codec.js";
import { detachedSessionManifestName } from "./session-cold-storage-detached-manifest.js";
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

export function detachArchivedSessionInTransaction(
  database: OpenClawAgentDatabase,
  storePath: string,
  candidate: SessionDetachmentCandidate,
  admissionIdentities: readonly string[],
  authorize: () => void,
): boolean {
  const prepared = prepareArchivedSessionDetachment(
    database,
    storePath,
    candidate,
    admissionIdentities,
  );
  if (!prepared) {
    authorize();
    return false;
  }
  const {
    entry,
    sessionKey,
    lastActivityAt,
    windows,
    archiveDirectory,
    plans,
    protectedIds,
    keys,
  } = prepared;
  const manifestWindows = windows.map(({ archive, chunks }) => {
    const files = chunks.map((chunk) => {
      verifyPublishedSessionColdArchive(storePath, chunk);
      return { sha256: chunk.archive_sha256, firstSeq: chunk.first_seq, lastSeq: chunk.last_seq };
    });
    if (files.length === 0) {
      const verified = readVerifiedSessionColdChunk(database.db, storePath, archive);
      let firstSeq: number | undefined;
      for (const record of decodeSessionColdRecords(verified.bytes, verified.archive)) {
        if (record.kind === "event") {
          firstSeq = record.row.seq;
          break;
        }
      }
      if (firstSeq === undefined) {
        throw new Error("Cold detachment requires a transcript event sequence");
      }
      files.push({ sha256: archive.archive_sha256, firstSeq, lastSeq: archive.last_seq });
    }
    return { sessionId: archive.session_id, coldPublishedAt: archive.archived_at, chunks: files };
  });
  const bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      agentId: database.agentId,
      sessionKey,
      sessionId: entry.sessionId,
      createdAt: entry.createdAt,
      archivedAt: candidate.archived_at,
      lastActivityAt,
      label: entry.label,
      displayName: entry.displayName,
      parentSessionKey: entry.parentSessionKey,
      windows: manifestWindows,
    }) + "\n",
  );
  const archiveName = detachedSessionManifestName(entry.sessionId);
  authorize();
  publishEncodedSessionTranscriptArchive({
    archiveDirectory,
    archiveName,
    bytes,
    sha256: hashSessionArchiveBytes(bytes),
  });
  requireDirectorySync(syncDirectorySync(archiveDirectory), "Cold detachment manifest directory");
  deleteMaterializedSessionStatePlans(database, plans, protectedIds, keys, undefined, {
    disposition: "detach",
  });
  if (readSessionGenerationIdsForKeys(database, keys, { exactStoredKeys: true }).length > 0) {
    throw new Error("Archived session changed before detachment");
  }
  deleteSessionEntryRows(database, sessionKey, { deleteOwnedWindows: true, validatedEntry: entry });
  return true;
}

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { sessionChangeAffectsStoredRow } from "../../sessions/session-row-facts.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import {
  isSessionActivitySummaryCompatible,
  readSessionActivitySummary,
} from "./activity-summary.js";
import {
  readPreparedSessionEntryChange,
  readPreparedSessionEntryPublicationSource,
  readPreparedSessionSharingChange,
} from "./session-accessor.sqlite-entry-cache-publication-state.js";
import type {
  SessionActorHotState,
  SessionActorLifetime,
  SessionActorOutcome,
} from "./session-actor-contract.js";
import { shareSessionActorEntryFields } from "./session-actor-entry-fields.js";
import {
  chargeSessionActorReplicaEntryFields,
  estimateSessionActorReplicaBytes,
  indexSessionActorReplicaCell,
  retainSessionActorReplicaCell,
  sessionActorReplicaTargetKey,
  unindexSessionActorReplicaCell,
} from "./session-actor-replica-index.js";
import {
  readSessionActorParticipantPostimage,
  readSessionActorProjectionReceiptFromCells,
  sessionActorReplicaCellsForPath,
  scopedWriteToken,
  scopedWriteTokens,
} from "./session-actor-replica-receipts.js";
import type {
  FileTarget,
  ReplicaCell,
  ReplicaPool,
  SessionActorEntryFacts,
} from "./session-actor-replica.types.js";
import { readSessionActorTranscriptAnchors } from "./session-actor-transcript-anchors.js";
import {
  advanceSessionActorTranscriptReplica,
  rewriteSessionActorTranscriptReplica,
  type SessionActorTranscriptReplica,
} from "./session-actor-transcript-replica.js";
import { isSessionEntryPublicationSourceCurrent } from "./session-entry-publication-source.js";
import { attachSessionEntrySnapshots } from "./session-entry-snapshot-values.js";
import type { SessionRowDatabaseFacts } from "./session-row-facts.types.js";
import type { SessionTranscriptAnchorSelection } from "./session-transcript-anchor-read.kernel.js";
import { readPreparedSessionTranscriptChange } from "./session-transcript-authority.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts.types.js";

const MAX_SNAPSHOTS = 128;
const MAX_BYTES = 8 * 1024 * 1024;

// Transcript producers replace changed rows and envelopes. Memoize array items
// (rows or exact-context events), not their immutable payload descendants.
const transcriptSizes = new WeakMap<object, number>();

const pool = resolveGlobalSingleton<ReplicaPool>(
  Symbol.for("openclaw.sessionActorReplicas"),
  () => ({
    cells: new Map(),
    cellsBySessionKey: new Map(),
    sharedFields: new Map(),
    snapshots: 0,
    bytes: 0,
  }),
  (owner) => {
    owner.unsubscribe?.();
    owner.unsubscribe = undefined;
    for (const cell of owner.cells.values()) {
      discard(cell);
    }
    owner.cells.clear();
    owner.cellsBySessionKey.clear();
    owner.snapshots = 0;
    owner.bytes = 0;
  },
);

export function ensureReplicaSubscription(): void {
  if (pool.unsubscribe) {
    return;
  }
  // Lifecycle cleanup also clears listeners; subscribe only when this owner resumes.
  pool.unsubscribe = sessionChanges.subscribeFacts((change) => {
    // Receipt installation reorders the LRU map, so visit the original cells once.
    const cellsBeforePublication = [
      ...("all" in change
        ? pool.cells.values()
        : (pool.cellsBySessionKey.get(change.sessionKey) ?? [])),
    ];
    const publishedKey =
      !("all" in change) && !change.factsInvalidated ? change.sessionKey : undefined;
    const created = publishedKey ? readPreparedSessionEntryChange(change, publishedKey) : undefined;
    const source = readPreparedSessionEntryPublicationSource(change);
    if (publishedKey && created?.fullEntry && typeof created.source.identity === "string") {
      const target: FileTarget = {
        sessionKey: publishedKey,
        database: {
          kind: "file",
          physicalIdentity: created.source.identity,
          birthtime: created.source.birthtime,
          nativeLocation: created.source.canonicalPath ?? created.source.filename,
        },
      };
      if (
        !pool.cells.has(sessionActorReplicaTargetKey(target)) &&
        isSessionEntryPublicationSourceCurrent(created.source)
      ) {
        // Creation already owns the complete entry; its first reader need not fetch it again.
        retainSessionActorEntryFacts(
          target.database,
          [
            {
              sessionKey: target.sessionKey,
              facts: {
                entry: created.fullEntry,
                snapshots: "full",
                projection: created.projection,
              },
            },
          ],
          created.source.incarnation,
        );
      }
    }
    for (const cell of cellsBeforePublication) {
      const { database, sessionKey } = cell.target;
      if (
        database.kind !== "file" ||
        !sessionChangeAffectsStoredRow(change, cell.publicationScope)
      ) {
        continue;
      }
      // A command's partial publication precedes its full receipt. Its native
      // token rejects superseded postimages without cancelling that receipt.
      const prepared = publishedKey === sessionKey ? created : undefined;
      const unchangedMarker =
        !prepared &&
        !("all" in change) &&
        !change.factsInvalidated &&
        (!change.facts || change.facts.kind === "unchanged");
      // Board writes use unchanged-entry markers, so they revoke row projection coverage.
      const unchangedEntry =
        unchangedMarker && cell.entry ? { ...cell.entry, projection: undefined } : undefined;
      const previousTranscript = cell.transcript;
      const participantPostimage = readSessionActorParticipantPostimage(
        { database, sessionKey },
        cell.snapshot,
        change,
      );
      const previous = cell.snapshot ?? cell.entry;
      const previousProjection = cell.snapshot
        ? { hasBoard: cell.snapshot.hasBoard }
        : cell.entry?.projection;
      discard(cell);
      if (participantPostimage) {
        retainSnapshot(cell, participantPostimage, cell.generation);
        if (previousTranscript) {
          retainTranscript(cell, previousTranscript);
        }
        continue;
      }
      const transcript = readPreparedSessionTranscriptChange(change);
      const rewrite =
        publishedKey === sessionKey && transcript?.kind === "postimage"
          ? transcript.value.actorRewrite
          : undefined;
      if (
        rewrite &&
        source.identity === database.physicalIdentity &&
        rewrite.postimage.writeToken ===
          scopedWriteToken({ database, sessionKey }, rewrite.postimage.dependencySessionIds)
      ) {
        retainSnapshot(cell, rewrite.postimage, cell.generation);
        const retained = rewriteSessionActorTranscriptReplica(previousTranscript, rewrite);
        if (retained) {
          retainTranscript(cell, retained);
        }
        continue;
      }
      if (
        !("all" in change) &&
        !change.factsInvalidated &&
        change.facts?.kind === "participants" &&
        previousTranscript
      ) {
        // Keep payloads private until a fresh actor snapshot confirms their transcript version.
        retainTranscript(cell, previousTranscript);
      }
      if (unchangedEntry) {
        // Transcript/metadata markers do not revoke an installed entry receipt.
        // Its original scoped token still rejects any unaccounted storage write.
        retainEntry(cell, unchangedEntry);
      }
      if (
        prepared &&
        source.identity === database.physicalIdentity &&
        isSessionEntryPublicationSourceCurrent(prepared.source) &&
        (!prepared.source.admission ||
          !prepared.actorPostimage ||
          (prepared.actorPostimage.writeToken !== undefined &&
            prepared.actorPostimage.writeToken ===
              scopedWriteToken(
                { database, sessionKey },
                prepared.actorPostimage.dependencySessionIds,
              )))
      ) {
        if (prepared.actorPostimage) {
          retainSnapshot(cell, prepared.actorPostimage, prepared.source.incarnation);
          if (
            previousTranscript &&
            previousTranscript.sessionId === prepared.actorPostimage.entry?.sessionId &&
            sameSessionTranscriptContextVersion(
              previousTranscript.version,
              prepared.actorPostimage.transcript.version,
            )
          ) {
            retainTranscript(cell, previousTranscript);
          }
          continue;
        }
        if (!prepared.fullEntry) {
          forgetUnused(cell);
          continue;
        }
        const dependencySessionIds = [prepared.fullEntry.sessionId];
        const writeToken = scopedWriteToken({ database, sessionKey }, dependencySessionIds);
        if (writeToken) {
          const projection =
            prepared.projection ??
            (previous?.entry?.sessionId === prepared.fullEntry.sessionId &&
            previous.entry.lifecycleRevision === prepared.fullEntry.lifecycleRevision &&
            previousProjection
              ? { hasBoard: previousProjection.hasBoard }
              : undefined);
          // Metadata receipts retain side-table facts when their writer did not change sharing.
          const sharingUnchanged = readPreparedSessionSharingChange(change) === "unchanged";
          retainEntry(cell, {
            target: cell.target,
            entry: prepared.fullEntry,
            dependencySessionIds,
            writeToken,
            snapshots: "full",
            projection,
            members: sharingUnchanged ? previous?.members : undefined,
            participants: sharingUnchanged ? previous?.participants : undefined,
          });
        }
      }
      // Keep a bounded empty slot through pending publication so its complete
      // entry receipt can install without retaining a reader handle.
      if (!change.factsInvalidated && !unchangedMarker) {
        forgetUnused(cell);
      }
    }
  });
}

function discard(cell: ReplicaCell): void {
  if (cell.snapshot || cell.entry || cell.transcript) {
    pool.snapshots -= 1;
  }
  // Shared charges live until the last resident cell releases the immutable field.
  for (const field of cell.sharedFields ?? []) {
    const retained = pool.sharedFields.get(field)!;
    if (--retained.references === 0) {
      pool.bytes -= retained.bytes;
      pool.sharedFields.delete(field);
    }
  }
  cell.sharedFields = undefined;
  pool.bytes -= cell.bytes;
  cell.transcript = undefined;
  cell.transcriptBytes = 0;
  cell.snapshot = undefined;
  cell.entry = undefined;
  cell.bytes = 0;
}

function retainEntry(cell: ReplicaCell, entry: SessionActorEntryFacts): void {
  discard(cell);
  entry.entry = shareSessionActorEntryFields(entry.entry);
  cell.entry = freezeTrustedJsonSnapshot(entry);
  cell.bytes = chargeSessionActorReplicaEntryFields(pool, cell, entry);
  pool.snapshots += 1;
  pool.bytes += cell.bytes;
  touch(cell);
}

function retainSnapshot(
  cell: ReplicaCell,
  state: SessionActorHotState,
  generation: string | undefined,
): void {
  if (cell.snapshot === state && cell.generation === generation) {
    return touch(cell);
  }
  const previousTranscript = cell.transcript;
  discard(cell);
  // Worker-decoded facts are plain data. Protect borrowed reads without inspecting
  // their shape again; unchanged frozen subtrees retain their identity.
  freezeTrustedJsonSnapshot(state.target);
  state.entry = shareSessionActorEntryFields(state.entry);
  freezeTrustedJsonSnapshot(state.entry);
  freezeTrustedJsonSnapshot(state.members);
  freezeTrustedJsonSnapshot(state.participants);
  Object.freeze(state.dependencySessionIds);
  Object.freeze(state.transcript.watermark);
  cell.snapshot = state;
  cell.generation = generation;
  cell.bytes = chargeSessionActorReplicaEntryFields(pool, cell, state);
  pool.snapshots += 1;
  pool.bytes += cell.bytes;
  if (
    previousTranscript &&
    previousTranscript.sessionId === state.entry?.sessionId &&
    sameSessionTranscriptContextVersion(previousTranscript.version, state.transcript.version)
  ) {
    retainTranscript(cell, previousTranscript);
  }
  touch(cell);
}

function retainTranscript(cell: ReplicaCell, transcript: SessionActorTranscriptReplica): void {
  if (!cell.snapshot && !cell.entry && !cell.transcript) {
    pool.snapshots += 1;
  }
  const previousBytes = cell.transcriptBytes;
  const bytes = estimateSessionActorReplicaBytes(transcript, transcriptSizes);
  cell.transcript = transcript;
  cell.transcriptBytes = bytes;
  cell.bytes += bytes - previousBytes;
  pool.bytes += bytes - previousBytes;
  touch(cell);
}

/** The caller already borrowed this immutable postimage under its live actor authority. */
export function readSessionActorTranscriptReplica(
  state: SessionActorHotState,
): SessionActorTranscriptReplica | undefined {
  const cell = pool.cells.get(sessionActorReplicaTargetKey(state.target));
  return cell?.snapshot?.writeToken === state.writeToken ? cell.transcript : undefined;
}

export function retainSessionActorTranscriptReplica(
  state: SessionActorHotState,
  transcript: SessionActorTranscriptReplica,
): void {
  const cell = pool.cells.get(sessionActorReplicaTargetKey(state.target));
  if (cell?.snapshot?.writeToken === state.writeToken) {
    retainTranscript(cell, transcript);
  }
}

function forgetUnused(cell: ReplicaCell): void {
  const key = sessionActorReplicaTargetKey(cell.target);
  const empty = !cell.snapshot && !cell.entry && !cell.transcript;
  if (!cell.handles && empty && pool.cells.get(key) === cell) {
    pool.cells.delete(key);
    unindexSessionActorReplicaCell(pool, cell);
  }
}

function touch(cell: ReplicaCell): void {
  const key = sessionActorReplicaTargetKey(cell.target);
  const replaced = pool.cells.get(key);
  if (replaced && replaced !== cell) {
    discard(replaced);
    unindexSessionActorReplicaCell(pool, replaced);
  }
  pool.cells.delete(key);
  pool.cells.set(key, cell);
  indexSessionActorReplicaCell(pool, cell);
  for (const candidate of pool.cells.values()) {
    if (!candidate.snapshot && !candidate.entry && !candidate.transcript) {
      forgetUnused(candidate);
      continue;
    }
    // Live handles retain empty cells; only resident payloads consume the cache budget.
    if (pool.snapshots <= MAX_SNAPSHOTS && (pool.bytes <= MAX_BYTES || pool.snapshots === 1)) {
      break;
    }
    if (
      pool.snapshots <= MAX_SNAPSHOTS &&
      candidate.transcript &&
      (candidate.snapshot || candidate.entry)
    ) {
      // Drop reloadable history before the entry reference that keeps append receipts compact.
      pool.bytes -= candidate.transcriptBytes;
      candidate.bytes -= candidate.transcriptBytes;
      candidate.transcript = undefined;
      candidate.transcriptBytes = 0;
      if (pool.bytes <= MAX_BYTES) {
        break;
      }
    }
    discard(candidate);
    forgetUnused(candidate);
  }
}

export function readSessionActorProjectionReceipt(params: {
  path: string;
  sessionId: string;
  sessionKey?: string;
}): SessionTranscriptProjectionReceipt | undefined {
  return readSessionActorProjectionReceiptFromCells(
    params.sessionKey === undefined
      ? pool.cells.values()
      : (pool.cellsBySessionKey.get(params.sessionKey) ?? []),
    touch,
    params,
  );
}

function readCurrentEntryCell(target: FileTarget, admitted?: DatabasePathIdentity) {
  ensureReplicaSubscription();
  const cell = pool.cells.get(sessionActorReplicaTargetKey(target));
  const state = cell?.snapshot ?? cell?.entry;
  if (!cell || !state || cell.generation === undefined) {
    return undefined;
  }
  const token = scopedWriteToken(target, state.dependencySessionIds);
  if (
    (admitted &&
      (admitted.key !== `file:${target.database.physicalIdentity}` ||
        admitted.birthtime !== target.database.birthtime)) ||
    (token && token !== state.writeToken)
  ) {
    discard(cell);
    forgetUnused(cell);
    return undefined;
  }
  if (token) {
    touch(cell);
  }
  return token ? { cell, state, incarnation: cell.generation } : undefined;
}

function readReplicaActivitySummaryCompatibility(cell: ReplicaCell): boolean | null | undefined {
  const hot = cell.snapshot;
  if (!hot) {
    return cell.entry?.projection?.activitySummaryCompatible;
  }
  const summary = readSessionActivitySummary(hot.entry);
  if (!summary) {
    return undefined;
  }
  if (summary.generation !== hot.transcript.watermark.generation) {
    return false;
  }
  if (summary.coveredMessages === 0 && !summary.leafEntryId) {
    return true;
  }
  const projection = hot.transcript.projection;
  const state = projection?.state;
  if (
    !projection ||
    !state ||
    projection.cold ||
    projection.hasUnindexedPrefix ||
    projection.latestIndexedReset ||
    state.needsRebuild ||
    projection.hasUnclassified ||
    state.indexedSeq !== projection.latestSeq
  ) {
    return undefined;
  }
  const rows =
    cell.transcript &&
    sameSessionTranscriptContextVersion(cell.transcript.version, hot.transcript.version)
      ? cell.transcript.context?.rows
      : undefined;
  if (summary.leafEntryId && summary.leafEntryId !== state.leafEventId && !rows) {
    return undefined;
  }
  return isSessionActivitySummaryCompatible(summary, {
    generation: hot.transcript.watermark.generation,
    totalMessages: state.activeMessageCount,
    isOnActivePath: (entryId) =>
      entryId === state.leafEventId ||
      Boolean(
        rows?.some(
          ({ event }) => isRecord(event) && event.type !== "session" && event.id === entryId,
        ),
      ),
  });
}

/** Borrow frozen entry facts; callers copy changed fields and retain their own live authority. */
export function readSessionActorEntryFacts(
  target: FileTarget,
  snapshotFields: SessionActorEntryFacts["snapshots"] = "full",
): (SessionActorEntryFacts & { incarnation: string }) | undefined {
  const current = readCurrentEntryCell(target);
  if (!current) {
    return undefined;
  }
  const { cell, state, incarnation } = current;
  const snapshots = cell.snapshot ? "full" : (cell.entry?.snapshots ?? "full");
  const activitySummaryCompatible = readReplicaActivitySummaryCompatibility(cell);
  return Object.freeze({
    target: state.target,
    entry:
      state.entry && snapshotFields !== "full"
        ? Object.freeze(attachSessionEntrySnapshots({ ...state.entry }, {}, snapshotFields))
        : state.entry,
    members: state.members,
    participants: state.participants,
    coldArchiveAbsent:
      cell.snapshot?.transcript.modelContext.kind === "resident" ||
      cell.snapshot?.transcript.modelContext.reason === "projection",
    snapshots:
      snapshotFields === "full"
        ? snapshots
        : Object.freeze(
            snapshotFields.filter((field) => snapshots === "full" || snapshots.includes(field)),
          ),
    projection: cell.snapshot
      ? Object.freeze({
          hasBoard: cell.snapshot.hasBoard,
          activitySummaryWatermark: cell.snapshot.transcript.watermark,
          ...(activitySummaryCompatible === undefined ? {} : { activitySummaryCompatible }),
        })
      : cell.entry?.projection,
    dependencySessionIds: state.dependencySessionIds,
    writeToken: state.writeToken,
    incarnation,
  });
}

function readCurrentEntryCellForPath(
  params: { path: string; sessionKey: string },
  admitted?: DatabasePathIdentity,
) {
  ensureReplicaSubscription();
  const candidates = pool.cellsBySessionKey.get(params.sessionKey) ?? [];
  for (const { target } of sessionActorReplicaCellsForPath(candidates, params.path)) {
    const { database, sessionKey } = target;
    if (database.kind === "file" && sessionKey === params.sessionKey) {
      return readCurrentEntryCell({ database, sessionKey }, admitted);
    }
  }
  return undefined;
}

/** Only the complete actor postimage covers pending-input absence for its current window. */
export function readSessionActorEmptyPendingInputHistory(
  admitted: DatabasePathIdentity,
  sessionKey: string,
  sessionId: string,
) {
  const snapshot = readCurrentEntryCellForPath(
    { path: admitted.canonicalPath, sessionKey },
    admitted,
  )?.cell.snapshot;
  return snapshot?.entry?.sessionId === sessionId &&
    snapshot.pendingInputs.every((row) => row.consumed_event_id !== null)
    ? { status: snapshot.entry.status, lastRunId: snapshot.entry.lastRunId }
    : undefined;
}

/** Borrow current physical facts; the admitted reader retains disclosure authority. */
export function readSessionActorTranscriptStateFromReplica(params: {
  path: string;
  sessionKey: string;
  sessionId: string;
}) {
  const snapshot = readCurrentEntryCellForPath(params)?.cell.snapshot;
  return snapshot?.entry?.sessionId === params.sessionId ? snapshot : undefined;
}

/** Complete transcript bodies share the actor's receipt token and bounded residency. */
export function readSessionActorCompleteTranscriptFromReplica(params: {
  path: string;
  sessionKey: string;
  sessionId: string;
}) {
  const snapshot = readSessionActorTranscriptStateFromReplica(params);
  const context = snapshot && readSessionActorTranscriptReplica(snapshot)?.context;
  return snapshot && context?.rows
    ? {
        snapshot,
        rows: context.rows,
        activeLeafEntryId: context.activeLeafEntryId,
      }
    : undefined;
}

/** Recorded transcript facts survive actor release; delivery authority stays with the caller. */
export function readSessionActorTranscriptAnchorsFromReplica(
  params: { path: string; sessionKey: string; sessionId: string; agentId: string },
  selection: SessionTranscriptAnchorSelection,
) {
  const current = readCurrentEntryCellForPath(params);
  const snapshot = current?.cell.snapshot;
  return snapshot && snapshot.entry?.sessionId === params.sessionId
    ? readSessionActorTranscriptAnchors(
        snapshot,
        params,
        selection,
        current?.cell.transcript?.tail,
        current?.cell.transcript?.anchors,
      )
    : undefined;
}

/** Reuse complete actor facts before requesting the same row from the history worker. */
export function readSessionActorRowFacts(params: {
  path: string;
  sessionKey: string;
}): SessionRowDatabaseFacts | undefined {
  const current = readCurrentEntryCellForPath(params);
  const state = current?.state;
  const projection = current?.cell.snapshot
    ? {
        hasBoard: current.cell.snapshot.hasBoard,
        activitySummaryWatermark: current.cell.snapshot.transcript.watermark,
        activitySummaryCompatible: readReplicaActivitySummaryCompatibility(current.cell),
      }
    : current?.cell.entry?.projection;
  if (!state?.entry || !projection) {
    return undefined;
  }
  const summary = readSessionActivitySummary(state.entry);
  if (
    summary &&
    (!projection.activitySummaryWatermark || projection.activitySummaryCompatible === undefined)
  ) {
    return undefined;
  }
  const transcript = current?.cell.snapshot?.transcript.projection;
  // Raw active counts include pre-reset messages; only complete, unreset actors can answer here.
  const transcriptHasMessages =
    transcript && !transcript.cold && transcript.latestSeq === null
      ? false
      : transcript?.state &&
          !transcript.cold &&
          !transcript.hasUnindexedPrefix &&
          !transcript.latestIndexedReset &&
          !transcript.state.needsRebuild &&
          transcript.state.indexedSeq === transcript.latestSeq
        ? transcript.state.activeMessageCount > 0
        : undefined;
  // The row owns its mutable shell; nested facts already belong to the frozen replica.
  return {
    sessionKey: params.sessionKey,
    entry: attachSessionEntrySnapshots({ ...state.entry }, {}, "list"),
    hasBoard: projection.hasBoard,
    transcriptHasMessages,
    // An empty actor transcript settles its row facts; history needs the page's exact read.
    ...(transcriptHasMessages === false
      ? { transcriptPreview: null, transcriptTerminalModel: null, fallbackTitle: null }
      : {}),
    transcriptAssistantMessage: transcriptHasMessages === false ? null : "unknown",
    ...(summary
      ? {
          activitySummaryWatermark: projection.activitySummaryWatermark,
          activitySummaryCompatible: projection.activitySummaryCompatible,
        }
      : {}),
  };
}

/** A single cold entry batch and actor commands publish into the same bounded MAIN owner. */
export function retainSessionActorEntryFacts(
  database: FileTarget["database"],
  entries: readonly {
    sessionKey: string;
    facts: Omit<SessionActorEntryFacts, "target" | "writeToken" | "dependencySessionIds">;
  }[],
  incarnation: string,
): void {
  ensureReplicaSubscription();
  const prepared = entries.map(({ sessionKey, facts }) => ({
    target: { database, sessionKey },
    facts,
    dependencySessionIds: facts.entry ? [facts.entry.sessionId] : [],
  }));
  const tokens = scopedWriteTokens(database, prepared);
  if (!tokens) {
    return;
  }
  for (const [index, { target, facts, dependencySessionIds }] of prepared.entries()) {
    const writeToken = tokens[index]!;
    const cell = retainSessionActorReplicaCell(pool, target);
    if (cell.snapshot) {
      const current = scopedWriteToken(target, cell.snapshot.dependencySessionIds);
      if (current === cell.snapshot.writeToken) {
        touch(cell);
        continue;
      }
    }
    cell.generation = incarnation;
    retainEntry(cell, { ...facts, target, dependencySessionIds, writeToken });
  }
}

/** Handles retain their own authority; complete physical postimages survive handle release. */
export function createSessionActorReplica(params: {
  lifetime: SessionActorLifetime;
  target: FileTarget;
  currentGeneration: () => string | undefined;
}) {
  ensureReplicaSubscription();
  const target = structuredClone(params.target);
  const key = sessionActorReplicaTargetKey(target);
  const owned = retainSessionActorReplicaCell(pool, target);
  owned.handles += 1;
  let closed = false;

  const invalidate = () => {
    discard(owned);
    forgetUnused(owned);
  };
  const generation = (): string | undefined => {
    try {
      return params.currentGeneration();
    } catch {
      return undefined;
    }
  };
  const accepts = (
    state: SessionActorHotState,
    expectedGeneration: string | undefined,
    writeToken = scopedWriteToken(target, state.dependencySessionIds),
  ): boolean =>
    expectedGeneration !== undefined &&
    expectedGeneration === generation() &&
    sessionActorReplicaTargetKey(state.target) === key &&
    state.writeToken === writeToken;
  const install = (
    state: SessionActorHotState,
    expectedGeneration: string | undefined,
  ): boolean => {
    if (!accepts(state, expectedGeneration)) {
      return false;
    }
    retainSnapshot(owned, state, expectedGeneration);
    return owned.snapshot !== undefined;
  };
  // The writer FIFO orders production operations; cache installation needs only
  // the current scoped token, not a second reservation/settlement protocol.
  const begin = () => {
    params.lifetime.assertCurrent();
    if (closed) {
      throw new Error("Session actor replica is closed");
    }
    return generation();
  };

  return {
    /** Borrow the immutable revision only after validating its current physical generation. */
    read(this: void): SessionActorHotState | undefined {
      params.lifetime.assertReadable();
      if (closed || !owned.snapshot) {
        return undefined;
      }
      const token = scopedWriteToken(target, owned.snapshot.dependencySessionIds);
      if (token === undefined) {
        // An unrelated unsettled writer can temporarily fence disclosure without
        // discarding this session's still-valid postimage.
        return undefined;
      }
      if (!accepts(owned.snapshot, owned.generation, token)) {
        discard(owned);
        forgetUnused(owned);
        return undefined;
      }
      touch(owned);
      return owned.snapshot;
    },
    // Entry receipts belong to the physical database, not one worker connection.
    readEntry: () => (!closed ? readCurrentEntryCell(target)?.state : undefined),
    beginRead() {
      const expectedGeneration = begin();
      return (state: SessionActorHotState) => install(state, expectedGeneration);
    },
    beginCommand() {
      const previous = owned.snapshot;
      const previousTranscript = owned.transcript;
      const reference = previous ?? (owned.entry?.snapshots === "full" ? owned.entry : undefined);
      const previousGeneration = owned.generation;
      const expectedGeneration = begin();
      return {
        // Compression only: the worker must confirm this exact revision before using it.
        preimage: previousGeneration === expectedGeneration ? reference : undefined,
        settle<Value>(outcome: SessionActorOutcome<Value>): boolean {
          if (outcome.kind === "rolled-back") {
            const restored = previous !== undefined && install(previous, previousGeneration);
            if (restored && previousTranscript) {
              retainTranscript(owned, previousTranscript);
            }
            return restored;
          }
          if (outcome.kind === "unknown") {
            discard(owned);
            return false;
          }
          if (outcome.kind === "stale-version") {
            return install(outcome.postimage, expectedGeneration);
          }
          // The command owner has already validated the committed receipt.
          // Closing revokes this handle's disclosure, not accepted commit custody.
          const installed = install(outcome.receipt.postimage, expectedGeneration);
          if (installed) {
            retainTranscript(
              owned,
              advanceSessionActorTranscriptReplica(previousTranscript, outcome),
            );
          }
          return installed;
        },
      };
    },
    invalidate,
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      owned.handles -= 1;
      forgetUnused(owned);
    },
  };
}

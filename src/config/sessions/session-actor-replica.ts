import { sqliteDatabaseWriteScopeOwnerForPath } from "../../infra/sqlite-database-admission.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { sessionChangeAffectsStoredRow } from "../../sessions/session-row-facts.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import { readSessionActivitySummary } from "./activity-summary.js";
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
import { discard, sessionActorReplicaPool as pool } from "./session-actor-replica-pool.js";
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
  SessionActorEntryFacts,
} from "./session-actor-replica.types.js";
import { readSessionActorTranscriptAnchors } from "./session-actor-transcript-anchors.js";
import {
  advanceSessionActorTranscriptReplica,
  rewriteSessionActorTranscriptReplica,
  type SessionActorTranscriptReplica,
} from "./session-actor-transcript-replica.js";
import { isSessionEntryPublicationSourceCurrent } from "./session-entry-publication-source.js";
import {
  attachSessionEntrySnapshots,
  projectSessionRowEntry,
} from "./session-entry-snapshot-values.js";
import type { SessionRowDatabaseFacts } from "./session-row-facts.types.js";
import type { SessionTranscriptAccountingSeed } from "./session-transcript-accounting.types.js";
import type { SessionTranscriptAnchorSelection } from "./session-transcript-anchor-read.kernel.js";
import { readPreparedSessionTranscriptChange } from "./session-transcript-authority.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts.types.js";

const MAX_SNAPSHOTS = 128;
const MAX_BYTES = 64 * 1024 * 1024;

const transcriptSizes = new WeakMap<object, number>();

export function ensureReplicaSubscription(): void {
  if (pool.unsubscribe) {
    return;
  }
  pool.unsubscribe = sessionChanges.subscribeFacts((change) => {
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
      const prepared = publishedKey === sessionKey ? created : undefined;
      const unchangedMarker =
        !prepared &&
        !("all" in change) &&
        !change.factsInvalidated &&
        (!change.facts || change.facts.kind === "unchanged");
      const unchangedEntry =
        unchangedMarker && cell.entry ? { ...cell.entry, projection: undefined } : undefined;
      const previousTranscript = cell.transcript;
      const accountingSeed = cell.accountingSeed;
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
        retainSnapshot(cell, participantPostimage, cell.generation, accountingSeed);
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
        retainTranscript(cell, previousTranscript);
      }
      if (unchangedEntry) {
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
          retainSnapshot(
            cell,
            prepared.actorPostimage,
            prepared.source.incarnation,
            accountingSeed,
          );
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
      if (!change.factsInvalidated && !unchangedMarker) {
        forgetUnused(cell);
      }
    }
  });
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
  incoming: SessionActorHotState,
  generation: string | undefined,
  seed = cell.accountingSeed,
): void {
  const { transcript } = incoming;
  const matchingSeed =
    seed &&
    generation === cell.generation &&
    seed.sessionId === incoming.entry?.sessionId &&
    sameSessionTranscriptContextVersion(seed.version, transcript.version) &&
    (!transcript.contextStats || transcript.contextStats === seed.stats)
      ? seed
      : undefined;
  const state =
    matchingSeed && !transcript.contextStats
      ? { ...incoming, transcript: { ...transcript, contextStats: matchingSeed.stats } }
      : incoming;
  if (cell.snapshot === state && cell.generation === generation) {
    return touch(cell);
  }
  const previousTranscript = cell.transcript;
  discard(cell);
  cell.accountingSeed = matchingSeed;
  freezeTrustedJsonSnapshot(state.target);
  state.entry = shareSessionActorEntryFields(state.entry);
  freezeTrustedJsonSnapshot(state.entry);
  freezeTrustedJsonSnapshot(state.members);
  freezeTrustedJsonSnapshot(state.participants);
  Object.freeze(state.dependencySessionIds);
  Object.freeze(state.transcript.watermark);
  cell.snapshot = state;
  cell.generation = generation;
  if (
    generation &&
    state.version.postgresWriter !== undefined &&
    cell.target.database.kind === "file"
  ) {
    const scope = sqliteDatabaseWriteScopeOwnerForPath(
      cell.target.database.nativeLocation,
      cell.target.sessionKey,
    );
    if (scope) {
      pool.postgresOwners.set(scope, {
        key: sessionActorReplicaTargetKey(cell.target),
        generation,
        version: Object.freeze(state.version),
        writeToken: state.writeToken,
      });
    }
  }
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
    if (pool.snapshots <= MAX_SNAPSHOTS && (pool.bytes <= MAX_BYTES || pool.snapshots === 1)) {
      break;
    }
    if (
      pool.snapshots <= MAX_SNAPSHOTS &&
      candidate.transcript &&
      (candidate.snapshot || candidate.entry)
    ) {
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

export function preferredSessionPatchWriter(path: string, sessionKey: string): number | undefined {
  const scope = sqliteDatabaseWriteScopeOwnerForPath(path, sessionKey);
  return scope && pool.postgresOwners.get(scope)?.version.postgresWriter;
}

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

export function readSessionActorEmptyPendingInputHistory(
  admitted: DatabasePathIdentity,
  sessionKey: string,
  sessionId: string,
) {
  const snapshot = readCurrentEntryCellForPath(
    { path: admitted.canonicalPath, sessionKey },
    admitted,
  )?.cell.snapshot;
  return snapshot?.entry?.sessionId === sessionId && snapshot.hasUnconsumedInputs === false
    ? { status: snapshot.entry.status, lastRunId: snapshot.entry.lastRunId }
    : undefined;
}

export function readSessionActorTranscriptStateFromReplica(params: {
  path: string;
  sessionKey: string;
  sessionId: string;
}) {
  const snapshot = readCurrentEntryCellForPath(params)?.cell.snapshot;
  return snapshot?.entry?.sessionId === params.sessionId ? snapshot : undefined;
}

export function retainSessionActorAccounting(
  target: { path: string; sessionKey: string; sessionId: string },
  seed: SessionTranscriptAccountingSeed,
) {
  const cell = readCurrentEntryCellForPath(target)?.cell;
  const snapshot = cell?.snapshot;
  if (
    !cell ||
    !snapshot ||
    snapshot.transcript.contextStats ||
    snapshot.entry?.sessionId !== target.sessionId ||
    seed.sessionId !== target.sessionId
  ) {
    return;
  }
  retainSnapshot(cell, snapshot, cell.generation, seed);
}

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
      }
    : current?.cell.entry?.projection;
  if (!state?.entry || !projection) {
    return undefined;
  }
  const summary = readSessionActivitySummary(state.entry);
  if (summary && !projection.activitySummaryWatermark) {
    return undefined;
  }
  const transcript = current?.cell.snapshot?.transcript.projection;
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
  const entry = projectSessionRowEntry(state.entry);
  return {
    sessionKey: params.sessionKey,
    entry: entry === state.entry ? { ...entry } : entry,
    hasBoard: projection.hasBoard,
    transcriptHasMessages,
    ...(transcriptHasMessages === false
      ? { transcriptPreview: null, transcriptTerminalModel: null, fallbackTitle: null }
      : {}),
    transcriptAssistantMessage: transcriptHasMessages === false ? null : "unknown",
    ...(summary ? { activitySummaryWatermark: projection.activitySummaryWatermark } : {}),
  };
}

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

export function createSessionActorReplica(params: {
  lifetime: SessionActorLifetime;
  target: FileTarget;
  postgres?: boolean;
  currentGeneration: (postgresWriter?: number) => string | undefined;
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
  const generation = (postgresWriter?: number): string | undefined => {
    try {
      return params.currentGeneration(postgresWriter);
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
    expectedGeneration === generation(state.version.postgresWriter) &&
    sessionActorReplicaTargetKey(state.target) === key &&
    state.writeToken === writeToken;
  const postgresOwner = () => {
    const scope =
      params.postgres &&
      sqliteDatabaseWriteScopeOwnerForPath(target.database.nativeLocation, target.sessionKey);
    const owner = scope && pool.postgresOwners.get(scope);
    return owner &&
      owner.key === key &&
      owner.generation === generation(owner.version.postgresWriter)
      ? owner
      : undefined;
  };
  const postgresHandoff = () => {
    const owner = postgresOwner();
    return owner && { version: owner.version, writeToken: owner.writeToken };
  };
  const reconcile = (state: SessionActorHotState, expectedGeneration: string | undefined) => {
    const owner = postgresOwner();
    if (
      owner &&
      owner.version.postgresWriter !== state.version.postgresWriter &&
      owner.writeToken === state.writeToken &&
      accepts(state, expectedGeneration)
    ) {
      return { state: { ...state, version: owner.version }, generation: owner.generation };
    }
    return { state, generation: expectedGeneration };
  };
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
  const begin = () => {
    params.lifetime.assertCurrent();
    if (closed) {
      throw new Error("Session actor replica is closed");
    }
    return generation();
  };

  return {
    read(this: void): SessionActorHotState | undefined {
      params.lifetime.assertReadable();
      if (closed || !owned.snapshot) {
        return undefined;
      }
      const token = scopedWriteToken(target, owned.snapshot.dependencySessionIds);
      if (token === undefined) {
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
    readEntry: () => (!closed ? readCurrentEntryCell(target)?.state : undefined),
    postgresHandoff,
    beginRead() {
      const expectedGeneration = begin();
      return (state: SessionActorHotState) => {
        const current = reconcile(state, expectedGeneration);
        return install(current.state, current.generation);
      };
    },
    beginCommand() {
      const previous = owned.snapshot;
      const previousTranscript = owned.transcript;
      const reference = previous ?? (owned.entry?.snapshots === "full" ? owned.entry : undefined);
      const previousGeneration = owned.generation;
      const expectedGeneration = begin();
      let staleGeneration = expectedGeneration;
      return {
        preimage: previousGeneration === expectedGeneration ? reference : undefined,
        handoff: postgresHandoff(),
        accountingSeed:
          previousGeneration === expectedGeneration ? owned.accountingSeed : undefined,
        stalePostimage(state: SessionActorHotState): SessionActorHotState {
          const current = reconcile(state, expectedGeneration);
          staleGeneration = current.generation;
          return current.state;
        },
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
            return install(outcome.postimage, staleGeneration);
          }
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

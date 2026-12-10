import { worktreeRegistryPublication } from "../agents/worktrees/registry-publication.js";
import { rowToRecord } from "../agents/worktrees/registry-read.kernel.js";
import {
  readSessionActivitySummary,
  sameSessionActivitySummaryBinding,
} from "../config/sessions/activity-summary.js";
import { readPreparedSessionEntryChange } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { projectSessionEntryPredicateChange } from "../config/sessions/session-accessor.sqlite-sharing-acquisition.js";
import {
  pluginStatePublication,
  pluginStateReadDependenciesAffected,
} from "../plugin-state/plugin-state-publication.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import {
  emitSessionLifecycleEvent,
  onSessionIdentityMutation,
  onSessionLifecycleEvent,
} from "../sessions/session-lifecycle-events.js";
import { sessionChanges, type SessionRowChange } from "../sessions/session-row-changes.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import * as records from "./session-row-projection-record.js";
import { observeSessionRowProjectionRetention } from "./session-row-projection-retention.js";
import type { createSessionRowProjectionRevisions } from "./session-row-projection-revisions.js";
import { needsSessionRowFallbackTitle } from "./session-row-transcript-preview.js";

/** Apply committed metadata before observers without reacquiring it from SQLite. */
export function createSessionRowPublication(owner: {
  store: (path: string) => records.SessionRowStore | undefined;
  runAsOwner: <T>(run: () => T) => T;
  registryFactsReady: () => boolean;
  acquireEntry: (row: records.Row, entry: records.Row["storedEntry"]) => records.Row | undefined;
  placement: {
    publish: (sessionId: string, change: SessionRowChange) => boolean;
    invalidate: (sessionId: string) => void;
  };
  invalidateFacts: (row: records.Row, domain: true | "category") => boolean;
  invalidateSelection: () => void;
  enqueue: (row: records.Row | undefined) => void;
  defer: (row: records.Row) => void;
  deferArchive: (row: records.Row) => void;
  remove: (id: string) => void;
}) {
  function acquirePublishedEntry(
    row: records.Row,
    entry: NonNullable<records.Row["storedEntry"]>,
    databaseFacts?: records.RetainedSessionRowDatabaseFacts,
  ) {
    owner.runAsOwner(() => {
      if (entry.archivedAt !== undefined && !owner.registryFactsReady()) {
        owner.invalidateSelection();
        // Retain committed metadata while the independent lineage owner recovers.
        const previous = row.storedEntry ?? row.entry;
        const changedIdentity =
          previous &&
          (previous.sessionId !== entry.sessionId ||
            previous.lifecycleRevision !== entry.lifecycleRevision);
        owner.deferArchive({
          ...(changedIdentity ? records.renewGeneration(row) : row),
          publishedSource: row.publishedSource,
          storedEntry: entry,
          sharingEntry: entry,
          entryAcquisitionPending: true,
        });
        return;
      }
      // Board facts install after entry comparison and still require broad invalidation.
      if (databaseFacts && row.hasBoard !== databaseFacts.hasBoard) {
        owner.invalidateSelection();
      }
      const next = owner.acquireEntry(row, entry);
      if (next && databaseFacts) {
        next.retainedDatabaseFacts = databaseFacts;
        next.preparedAcpMeta = databaseFacts.acpMeta;
        next.preparedRuntimeOwnership = databaseFacts.runtimeOwnership;
        next.runtimeOwnershipDependencies = databaseFacts.runtimeOwnershipDependencies;
        next.hasBoard = databaseFacts.hasBoard;
      }
      owner.enqueue(next);
    });
  }
  return function publish(
    row: records.Row,
    change: Extract<SessionRowChange, { sessionKey: string }>,
    prepared = readPreparedSessionEntryChange(change, row.key),
  ) {
    if (!prepared?.entry || change.factsInvalidated) {
      owner.invalidateSelection();
    }
    const source = prepared?.source;
    const previousSource = row.publishedSource;
    if (
      source &&
      previousSource?.incarnation === source.incarnation &&
      previousSource.revision !== undefined &&
      source.revision !== undefined &&
      previousSource.revision > source.revision
    ) {
      return;
    }
    const store = owner.store(row.storeTarget.storePath);
    if (
      prepared &&
      (!source || store?.identity !== source.identity || store.birthtime !== source.birthtime)
    ) {
      return;
    }
    if (
      row.entry &&
      !change.factsInvalidated &&
      owner.placement.publish(row.entry.sessionId, change)
    ) {
      // This receipt changes only placement; the agent's prepared facets remain current.
      owner.defer(row);
      return;
    }
    const facts = change.facts;
    if (change.scope === "acp") {
      const entry = row.storedEntry;
      if (
        facts?.kind === "acp" &&
        (entry?.sessionId !== facts.sessionId ||
          (entry?.lifecycleRevision ?? null) !== facts.lifecycleRevision ||
          entry?.sessionStartedAt !== facts.sessionStartedAt)
      ) {
        return;
      }
      row.databaseFactsRevision++;
      row.pendingDatabaseFacts = undefined;
      const acpMeta = facts?.kind === "acp" ? freezeJsonSnapshot(facts.acp) : undefined;
      if (row.retainedDatabaseFacts) {
        row.retainedDatabaseFacts = { ...row.retainedDatabaseFacts, acpMeta };
      }
      row.preparedAcpMeta = acpMeta;
      owner.defer(row);
      return;
    }
    const sharingUnchanged =
      !change.factsInvalidated &&
      (facts?.kind === "unchanged" ||
        (!change.storePath && !facts && change.scope !== "session-entry"));
    if (facts?.kind === "removed") {
      owner.remove(records.identity(row));
      return;
    }
    if (prepared && !prepared.entry && !prepared.sharing) {
      return;
    }
    const previousFacts = row.retainedDatabaseFacts ?? row.pendingDatabaseFacts;
    const committed = prepared?.projection;
    const entry = prepared?.entry;
    const sameSession =
      entry &&
      previousFacts?.entry.sessionId === entry.sessionId &&
      previousFacts.entry.lifecycleRevision === entry.lifecycleRevision;
    const projection =
      committed ??
      (change.scope === "session-entry" &&
      sameSession &&
      (!readSessionActivitySummary(entry) || previousFacts.activitySummaryWatermark)
        ? previousFacts
        : undefined);
    const sameRuntimeOwner =
      sameSession &&
      previousFacts.entry.agentHarnessId === entry.agentHarnessId &&
      previousFacts.entry.modelSelectionLocked === entry.modelSelectionLocked &&
      previousFacts.entry.pluginOwnerId === entry.pluginOwnerId &&
      previousFacts.entry.previousSessionId === entry.previousSessionId;
    const activitySummaryWatermark =
      projection?.activitySummaryWatermark ??
      (sameSession ? previousFacts.activitySummaryWatermark : undefined);
    const sameTranscript =
      sameSession &&
      previousFacts.activitySummaryWatermark?.generation === activitySummaryWatermark?.generation &&
      previousFacts.activitySummaryWatermark?.maxSeq === activitySummaryWatermark?.maxSeq;
    const activitySummaryCompatible =
      committed?.activitySummaryCompatible !== undefined
        ? committed.activitySummaryCompatible
        : sameTranscript &&
            sameSessionActivitySummaryBinding(
              readSessionActivitySummary(entry),
              readSessionActivitySummary(previousFacts?.entry),
            )
          ? previousFacts?.activitySummaryCompatible
          : undefined;
    // Entry-only writes preserve Board/transcript facts. Shared facets retain their
    // independent lifetime; a changed binding requires preparation by that owner.
    const databaseFacts: records.RetainedSessionRowDatabaseFacts | undefined =
      entry && projection && !change.factsInvalidated
        ? {
            sessionKey: row.key,
            entry,
            hasBoard: projection.hasBoard,
            activitySummaryWatermark,
            activitySummaryCompatible,
            transcriptPreview: sameTranscript ? previousFacts.transcriptPreview : undefined,
            transcriptHasMessages: sameTranscript ? previousFacts.transcriptHasMessages : undefined,
            transcriptAssistantMessage: sameTranscript
              ? previousFacts.transcriptAssistantMessage
              : "unknown",
            transcriptTerminalModel: sameTranscript
              ? previousFacts.transcriptTerminalModel
              : undefined,
            // A title-fallback publication owes the first-message title from the next exact read.
            fallbackTitle:
              sameTranscript &&
              (previousFacts.fallbackTitle !== undefined || !needsSessionRowFallbackTitle(entry))
                ? previousFacts.fallbackTitle
                : undefined,
            runtimeOwnership: sameRuntimeOwner ? previousFacts.runtimeOwnership : undefined,
            runtimeOwnershipDependencies: sameRuntimeOwner
              ? previousFacts.runtimeOwnershipDependencies
              : undefined,
            acpMeta:
              sameSession && previousFacts.entry.sessionStartedAt === entry.sessionStartedAt
                ? previousFacts.acpMeta
                : undefined,
            worktree: !entry.worktree
              ? null
              : sameSession && previousFacts.entry.worktree?.id === entry.worktree.id
                ? previousFacts.worktree
                : undefined,
            repositoryWorkspace: !entry.repositoryWorkspaceId
              ? null
              : sameSession &&
                  previousFacts.entry.repositoryWorkspaceId === entry.repositoryWorkspaceId
                ? previousFacts.repositoryWorkspace
                : undefined,
          }
        : undefined;
    const participantEntry =
      !prepared && !change.factsInvalidated && facts?.kind === "participants"
        ? projectSessionEntryPredicateChange({ entry: row.sharingEntry }, facts)
        : undefined;
    if (participantEntry) {
      const next = freezeJsonSnapshot(participantEntry);
      const retained =
        previousFacts && previousFacts.entry === row.sharingEntry
          ? { ...previousFacts, entry: next }
          : undefined;
      records.invalidateDatabaseFacts(row, retained);
      if (row.sharingEntry === row.storedEntry) {
        acquirePublishedEntry(row, next, retained);
      } else {
        owner.defer({ ...row, sharingEntry: next });
      }
      return;
    }
    if (
      !prepared &&
      !change.factsInvalidated &&
      facts?.kind === "category" &&
      row.sharingEntry?.sessionId === facts.sessionId
    ) {
      const { category: _previousCategory, ...sharingEntry } = row.sharingEntry;
      const next = freezeJsonSnapshot({
        ...sharingEntry,
        ...(facts.category !== null ? { category: facts.category } : {}),
      });
      const retained =
        previousFacts?.entry === row.sharingEntry ? { ...previousFacts, entry: next } : undefined;
      records.invalidateDatabaseFacts(row, retained);
      if (row.sharingEntry === row.storedEntry) {
        acquirePublishedEntry(row, next, retained);
      } else {
        owner.defer({ ...row, sharingEntry: next });
      }
      return;
    }
    records.invalidateDatabaseFacts(row, databaseFacts);
    if (
      !prepared &&
      !change.factsInvalidated &&
      facts?.kind === "owner" &&
      row.sharingEntry?.sessionId === facts.sessionId &&
      (row.sharingEntry.lifecycleRevision ?? null) === facts.lifecycleRevision
    ) {
      const { owner: _previousOwner, ...sharingEntry } = row.sharingEntry;
      const next = freezeJsonSnapshot({
        ...sharingEntry,
        ...(facts.owner ? { owner: structuredClone(facts.owner) } : {}),
      });
      if (row.sharingEntry === row.storedEntry) {
        acquirePublishedEntry(row, next);
      } else {
        owner.defer({ ...row, sharingEntry: next });
      }
      return;
    }
    if (!prepared && !sharingUnchanged) {
      row.publishedSource = undefined;
    }
    if (
      !prepared?.entry &&
      change.factsInvalidated &&
      owner.invalidateFacts(row, change.factsInvalidated)
    ) {
      // Category uncertainty cannot retire an otherwise current row identity.
      owner.defer(row);
      return;
    }
    if (row.entry && change.scope !== "session-entry") {
      owner.placement.invalidate(row.entry.sessionId);
    }
    if (prepared?.entry) {
      acquirePublishedEntry(
        {
          ...row,
          publishedSource: prepared.source,
          unresolvedDatabaseFacts: undefined,
        },
        prepared.entry,
        databaseFacts,
      );
      return;
    }
    if (prepared?.sharing) {
      const sharing = prepared.sharing;
      const next =
        row.entry?.sessionId !== sharing.sessionId ||
        row.entry.lifecycleRevision !== sharing.lifecycleRevision
          ? records.renewGeneration(row)
          : { ...row };
      next.publishedSource = prepared.source;
      next.sharingEntry = sharing;
      if (sharing.archivedAt !== undefined && !owner.registryFactsReady()) {
        owner.deferArchive(next);
      } else {
        owner.defer(next);
      }
      return;
    }
    if (
      !sharingUnchanged &&
      (!facts ||
        facts.kind === "entry" ||
        change.factsInvalidated ||
        (facts.kind === "owner" &&
          (row.sharingEntry?.sessionId !== facts.sessionId ||
            (row.sharingEntry.lifecycleRevision ?? null) !== facts.lifecycleRevision)) ||
        ((facts.kind === "member" || facts.kind === "category") &&
          row.sharingEntry?.sessionId !== facts.sessionId))
    ) {
      row.sharingEntry = undefined;
    }
    owner.defer(row);
  };
}

export function subscribeSessionRowPublications({
  rows,
  byKey,
  dirty,
  revisions,
  advanceRevision,
  ensureMaterialized,
  publishTranscript,
  invalidateMembership,
  mark,
  mutateGeneration,
}: {
  rows: ReadonlyMap<string, records.Row>;
  byKey: ReadonlyMap<string, ReadonlySet<string>>;
  dirty: Set<string>;
  revisions: Pick<
    ReturnType<typeof createSessionRowProjectionRevisions>,
    "invalidate" | "publishFacts"
  >;
  advanceRevision: () => void;
  ensureMaterialized: () => Promise<void>;
  publishTranscript: Parameters<typeof sessionChanges.subscribeFacts>[0];
  invalidateMembership: Parameters<typeof sessionChanges.subscribeFacts>[0];
  mark: Parameters<typeof sessionChanges.subscribeProjection>[0];
  mutateGeneration: Parameters<typeof onSessionIdentityMutation>[0];
}): Array<() => void> {
  return [
    observeSessionRowProjectionRetention(rows),
    worktreeRegistryPublication.subscribeFacts((change) => {
      if (change.kind !== "committed" && change.kind !== "unknown") {
        return;
      }
      const changed = new Set<records.Row>();
      const deleted = new Set<string>();
      if (change.kind === "committed") {
        for (const [key, fact] of change.receipt.facts) {
          if (fact.kind === "absent") {
            if (key.startsWith('["worktrees",')) {
              deleted.add(key);
            }
            continue;
          }
          if (
            fact.kind !== "postimage" ||
            !("id" in fact.value) ||
            fact.value.owner_kind !== "session" ||
            !fact.value.owner_id
          ) {
            continue;
          }
          const worktree = rowToRecord(fact.value);
          if (isIncognitoSessionKey(fact.value.owner_id)) {
            // Memory-only conversations never enter the resident roster.
            const sessionKey = fact.value.owner_id;
            queueMicrotask(() =>
              emitSessionLifecycleEvent({ sessionKey, reason: "workspace", scope: "runtime" }),
            );
          }
          for (const id of byKey.get(`key:${worktree.ownerId}`) ?? []) {
            const row = rows.get(id);
            if (!row || row.storedEntry?.worktree?.id !== worktree.id) {
              continue;
            }
            row.missingWorktree = undefined;
            const previous = row.retainedDatabaseFacts?.worktree?.record;
            if (
              previous &&
              previous.removedAt === worktree.removedAt &&
              previous.snapshotRef === worktree.snapshotRef
            ) {
              continue;
            }
            records.invalidateDatabaseFacts(
              row,
              row.retainedDatabaseFacts && {
                ...row.retainedDatabaseFacts,
                worktree: { record: worktree },
              },
            );
            changed.add(row);
          }
        }
      }
      if (change.kind === "unknown" || deleted.size) {
        for (const row of rows.values()) {
          if (!row.storedEntry?.worktree) {
            continue;
          }
          if (
            change.kind !== "unknown" &&
            !deleted.has(JSON.stringify(["worktrees", row.storedEntry.worktree.id]))
          ) {
            continue;
          }
          row.missingWorktree = undefined;
          records.invalidateDatabaseFacts(
            row,
            row.retainedDatabaseFacts && { ...row.retainedDatabaseFacts, worktree: undefined },
          );
          changed.add(row);
        }
      }
      if (!changed.size) {
        return;
      }
      advanceRevision();
      for (const row of changed) {
        dirty.add(records.identity(row));
        revisions.publishFacts(row);
      }
      queueMicrotask(() => {
        for (const row of changed) {
          emitSessionLifecycleEvent({
            sessionKey: row.key,
            agentId: row.agentId,
            reason: "workspace",
            scope: "runtime",
          });
        }
        void ensureMaterialized().catch(() => {});
      });
    }),
    pluginStatePublication.subscribeFacts((change) => {
      if (change.kind === "pending" || change.kind === "settled") {
        return;
      }
      const changed: records.Row[] = [];
      // Plugin writes are frequent; avoid an iterator result for every resident row.
      rows.forEach((row) => {
        if (
          !row.runtimeOwnershipDependencies?.length ||
          !pluginStateReadDependenciesAffected(row.runtimeOwnershipDependencies, change)
        ) {
          return;
        }
        records.invalidateDatabaseFacts(
          row,
          row.retainedDatabaseFacts && {
            ...row.retainedDatabaseFacts,
            runtimeOwnership: undefined,
            runtimeOwnershipDependencies: undefined,
          },
        );
        dirty.add(records.identity(row));
        changed.push(row);
      });
      if (changed.length > 0) {
        advanceRevision();
        revisions.invalidate(true);
        for (const row of changed) {
          revisions.publishFacts(row);
        }
        // Facts install synchronously; preparation starts after the publication frame.
        queueMicrotask(() => void ensureMaterialized().catch(() => {}));
      }
    }),
    sessionChanges.subscribeFacts(publishTranscript),
    sessionChanges.subscribeFacts(invalidateMembership),
    sessionChanges.subscribeProjection(mark),
    // Participant writers publish facts before their display-only lifecycle notice.
    onSessionLifecycleEvent((change) => {
      if (change.reason !== "participants") {
        mark(change);
      }
    }),
    onSessionIdentityMutation(mutateGeneration),
  ];
}

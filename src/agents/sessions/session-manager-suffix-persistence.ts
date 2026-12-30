import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  isPendingBackgroundResultMessage,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  readTranscriptIdentityByEventId,
  replaceTranscriptSuffixEventsSync,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import {
  loadTranscriptSuffixEventsBoundedSync,
  readPreviousIndexedTranscriptEventSync,
} from "../../config/sessions/session-accessor.sqlite-suffix-read.js";
import type { SessionMaintenanceOperations } from "../../config/sessions/session-manager-write-contract.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { sameSessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.js";
import type {
  SessionTranscriptMaintenanceRead,
  SessionTranscriptMaintenanceFacts,
} from "../../config/sessions/session-transcript-hydration.types.js";
import {
  SYNC_REBUILD_MAX_BYTES,
  SYNC_REBUILD_MAX_ROWS,
} from "../../config/sessions/session-transcript-index.js";
import { startSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import { sameSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  withOwnedSessionTranscriptWriterFence,
} from "../../config/sessions/transcript-write-context.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { recordModelFallbackStop } from "../model-fallback-stop.js";
import { isIndexedSessionEntry, parseOpaqueLeafEntry } from "./session-manager-codec.js";
import { prepareSessionManagerSync } from "./session-manager-incognito-scope.js";
import { prepareSessionManagerHydration } from "./session-manager-incognito.js";
import { receiveSessionManagerCommit } from "./session-manager-persistence-error.js";
import { SessionManagerPersistence } from "./session-manager-persistence.js";
import type { SessionEntry } from "./session-manager-types.js";
import { keepPendingResults } from "./session-manager-view-types.js";
import { withSessionManagerWrite } from "./session-manager-write-admission.js";
import {
  runSessionPersistenceAsync,
  runSessionPersistenceSync,
  sessionPersistenceStep,
  type SessionPersistenceStep,
} from "./session-persistence-operation.js";

const isPendingResultEntry = (entry: SessionEntry) =>
  entry.type === "message" && isPendingBackgroundResultMessage(entry.message);

const isCommandExitEntry = (entry: SessionEntry) =>
  entry.type === "message" &&
  entry.message.role === "custom" &&
  entry.message.customType === "openclaw:shell-approval-outcome";

export type TrimOptions = {
  preserveTrailing?(entry: SessionEntry): boolean;
  [keepPendingResults]?: true;
};

export class SessionManagerSuffixPersistence extends SessionManagerPersistence {
  /** @deprecated Await removeTrailingEntriesAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  removeTrailingEntries(
    predicate: (entry: SessionEntry) => boolean,
    options?: { preserveTrailing?: (entry: SessionEntry) => boolean },
  ): number {
    prepareSessionManagerSync("removeTrailingEntries", this.persistenceTarget, this);
    return runSessionPersistenceSync(this.prepareTrailingEntriesRemoval(predicate, options));
  }

  async removeTrailingEntriesAsync(
    predicate: (entry: SessionEntry) => boolean,
    options?: TrimOptions,
  ): Promise<number> {
    return withSessionManagerWrite(this, async (admission) => {
      if (!admission) {
        return runSessionPersistenceSync(this.prepareTrailingEntriesRemoval(predicate, options));
      }
      const target = this.persistenceTarget!;
      const identity = { ...target };
      const version = this.transcriptVersion;
      const assertNavigation = this.captureTranscriptNavigationAssertion();
      const assertOwned = captureOwnedTranscriptWriteAssertion(identity);
      const assertCurrent = () => {
        admission.assertCurrent();
        this.assertTranscriptWorkerWriteActive(admission.database);
        assertOwned();
        assertNavigation();
        if (
          !sameSessionTranscriptTargetBinding(identity, this.persistenceTarget) ||
          this.transcriptVersion !== version
        ) {
          throw new Error("Session transcript changed during suffix preparation");
        }
      };
      const reader = prepareSessionManagerHydration(target, { lane: sessionStoreLane });
      const { env: _env, ...scope } = withOwnedSessionTranscriptWriterFence(target);
      const { withSessionMetadataWorker } = await import("./session-manager-metadata-runtime.js");
      assertCurrent();
      return withSessionMetadataWorker(
        admission.options,
        admission.database,
        assertCurrent,
        async (worker) =>
          runSessionPersistenceAsync(
            this.prepareTrailingEntriesRemoval(predicate, options, {
              read: async (request) => {
                const result = await reader.readMaintenance(request);
                reader.assertCurrent();
                assertCurrent();
                return result;
              },
              replace: async (args) => {
                const receipt = await receiveSessionManagerCommit(
                  "session.transcript.replaceSuffix",
                  () =>
                    worker.execute({
                      type: "session.transcript.replaceSuffix",
                      input: { scope: { ...scope, storePath: admission.database.path }, args },
                    }),
                );
                const result = receipt.value;
                if (result.projectionNeedsReconcile && !receipt.failure) {
                  startSessionTranscriptIndexReconcile({
                    ...admission.options,
                    preferredSessionId: identity.sessionId,
                  });
                }
                try {
                  if (receipt.failure) {
                    throw receipt.failure;
                  }
                  assertCurrent();
                } catch (cause) {
                  const error = new Error(
                    "Session transcript suffix committed but view publication failed",
                    { cause },
                  );
                  error.name = "SessionSuffixCommittedError";
                  recordModelFallbackStop(error);
                  this.invalidateTranscriptView(error);
                  throw error;
                }
                return result;
              },
            }),
          ),
      );
    });
  }

  private *prepareTrailingEntriesRemoval(
    predicate: (entry: SessionEntry) => boolean,
    options?: TrimOptions,
    worker?: {
      read(request: SessionTranscriptMaintenanceRead): Promise<SessionTranscriptMaintenanceFacts>;
      replace(
        args: SessionMaintenanceOperations["session.transcript.replaceSuffix"]["input"]["args"],
      ): Promise<SessionMaintenanceOperations["session.transcript.replaceSuffix"]["output"]>;
    },
  ): Generator<SessionPersistenceStep, number, void> {
    if (worker) {
      this.assertTranscriptWorkerWriteActive();
    } else {
      this.assertTranscriptWriteActive();
    }
    const keepsBackground = options?.[keepPendingResults];
    const isBackgroundEntry = (entry: SessionEntry) =>
      isPendingResultEntry(entry) || (keepsBackground && isCommandExitEntry(entry));
    const activeBranch = this.getBranch();
    const removableEntryIds = new Set<string>();
    let scanStart = activeBranch.length;
    let candidateRemoveStart = scanStart;
    while (scanStart > 0) {
      const entry = activeBranch[scanStart - 1];
      const kept =
        entry &&
        ((keepsBackground && isBackgroundEntry(entry)) ||
          (!removableEntryIds.size && options?.preserveTrailing?.(entry)));
      if (!entry || (!kept && !predicate(entry))) {
        break;
      }
      scanStart -= 1;
      if (!kept) {
        removableEntryIds.add(entry.id);
        candidateRemoveStart = scanStart;
      }
    }
    if (removableEntryIds.size === 0) {
      return 0;
    }
    const target = this.persistenceTarget;
    const readSeq = (owner: NonNullable<typeof target>, eventId: string) =>
      sessionPersistenceStep(
        () =>
          readTranscriptIdentityByEventId(
            openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteTranscriptReadScope(owner))),
            owner.sessionId,
            eventId,
          )?.seq,
        worker
          ? async () => (await worker.read({ operation: "identity", eventId })).seq
          : undefined,
      );
    const candidate = activeBranch[candidateRemoveStart];
    const candidateSeq =
      target && isIndexedSessionEntry(candidate) ? yield* readSeq(target, candidate.id) : undefined;
    const persistedSuffixStartSeq = candidateSeq ?? this.persistedSuffixStartSeq;
    const scanned = activeBranch.slice(scanStart);
    const mayCrossGap = scanStart === 0 || scanned.some(isBackgroundEntry);
    if (this.boundedContextIncomplete && mayCrossGap && target) {
      const oldest = scanned.find((entry) => !isBackgroundEntry(entry));
      for (const start of [candidate, oldest]) {
        let nextSeq = (start && (yield* readSeq(target, start.id))) ?? persistedSuffixStartSeq;
        while (nextSeq !== undefined) {
          const beforeSeq = nextSeq;
          const previous = yield* sessionPersistenceStep(
            () => readPreviousIndexedTranscriptEventSync(target, beforeSeq)?.event,
            worker
              ? async () => (await worker.read({ operation: "previous", beforeSeq })).previous
              : undefined,
          );
          // SAFETY: Indexed SQLite transcript rows deserialize to the persisted SessionEntry union.
          const previousEntry = previous as SessionEntry | undefined;
          const pendingResult = previousEntry && isBackgroundEntry(previousEntry);
          if (previousEntry && !pendingResult && predicate(previousEntry)) {
            throw new RangeError(
              "Bounded transcript cleanup cannot cross the hydrated removal window",
            );
          }
          nextSeq = pendingResult ? yield* readSeq(target, previousEntry.id) : undefined;
        }
      }
    }
    this.ownTranscriptEntries([
      ...this.fileEntries,
      ...this.opaqueFileEntries.map((entry) => entry.record),
    ]);
    const current = new SessionManagerSuffixPersistence(this.cwd, undefined, this.fileEntries);
    current.opaqueFileEntries = this.opaqueFileEntries.map((entry) => ({ ...entry }));
    current.buildIndex();
    current.leafId = this.leafId;
    current.appendParentId = this.appendParentId;
    current.appendMode = this.appendMode;
    const currentEntries = current.getPersistedFileEntries();
    const candidatePersistedIndex = currentEntries.findIndex(
      (entry) => isRecord(entry) && entry.id === candidate?.id,
    );
    const retainedCustomData = new Map<string, unknown>(
      this.boundedContextIncomplete && candidatePersistedIndex >= 0
        ? currentEntries
            .slice(candidatePersistedIndex, candidatePersistedIndex + SYNC_REBUILD_MAX_ROWS)
            .flatMap((entry) =>
              isRecord(entry) &&
              entry.type === "custom" &&
              entry.customType !== BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE &&
              typeof entry.id === "string" &&
              entry.data !== undefined
                ? [[entry.id, entry.data] as const]
                : [],
            )
        : [],
    );
    let retainedCustomDataIds = [...retainedCustomData.keys()];
    const restoreCustomData = <T>(entry: T): T =>
      isRecord(entry) &&
      entry.type === "custom" &&
      typeof entry.id === "string" &&
      retainedCustomData.has(entry.id)
        ? { ...entry, data: retainedCustomData.get(entry.id) }
        : entry;
    let retainedContextPrefix =
      persistedSuffixStartSeq !== undefined && candidatePersistedIndex >= 0
        ? currentEntries.slice(0, candidatePersistedIndex)
        : [];
    let expectedPersistedEntries = currentEntries;
    let useFullTranscriptFallback = false;
    if (this.persistenceTarget && persistedSuffixStartSeq !== undefined) {
      try {
        const suffixTarget = this.persistenceTarget;
        const limits = {
          maxBytes: SYNC_REBUILD_MAX_BYTES,
          maxEvents: SYNC_REBUILD_MAX_ROWS,
          retainedCustomDataIds,
        };
        expectedPersistedEntries = yield* sessionPersistenceStep(
          () =>
            loadTranscriptSuffixEventsBoundedSync(suffixTarget, persistedSuffixStartSeq, limits),
          worker
            ? async () => {
                const result = await worker.read({
                  operation: "suffix",
                  startSeq: persistedSuffixStartSeq,
                  ...limits,
                });
                if (!result.events) {
                  throw new Error("Session suffix reader returned no events");
                }
                return result.events;
              }
            : undefined,
        );
        const projectedIds = new Set(
          expectedPersistedEntries.flatMap((entry) =>
            isRecord(entry) &&
            entry.type === "custom" &&
            typeof entry.id === "string" &&
            !Object.hasOwn(entry, "data")
              ? [entry.id]
              : [],
          ),
        );
        retainedCustomDataIds = retainedCustomDataIds.filter((id) => projectedIds.has(id));
      } catch (error) {
        const exceededPlanningLimit =
          error instanceof Error &&
          error.message.startsWith("Transcript suffix exceeds synchronous planning ");
        if (this.boundedContextIncomplete || !exceededPlanningLimit) {
          throw error;
        }
        retainedContextPrefix = [];
        expectedPersistedEntries = currentEntries;
        useFullTranscriptFallback = true;
      }
    }
    let expectedMutationAt = this.transcriptMutationAt;
    let lateEntries: SessionEntry[] = [];
    const stored = expectedPersistedEntries.filter(isIndexedSessionEntry);
    const leafIndex = stored.findLastIndex(({ id }) => id === this.leafId);
    const late = keepsBackground ? stored.slice(leafIndex + 1) : [];
    if (late.length > 0) {
      const facts = yield* sessionPersistenceStep<SessionTranscriptMaintenanceFacts | undefined>(
        () => undefined,
        worker ? () => worker.read({ operation: "version" }) : undefined,
      );
      const loaded = this.transcriptVersion;
      const updatedAt = facts?.version?.updatedAt ?? null;
      const rawSeq = (loaded?.rawSeq ?? 0) + late.length;
      if (
        loaded &&
        (facts?.rewrittenAt ?? Infinity) < (this.transcriptMutationAt ?? 0) &&
        sameSessionTranscriptContextVersion({ ...loaded, rawSeq, updatedAt }, facts?.version) &&
        !this.appendMode &&
        this.appendParentId === this.leafId &&
        late.every(
          (entry, index) =>
            isBackgroundEntry(entry) && entry.parentId === stored[leafIndex + index]?.id,
        )
      ) {
        expectedMutationAt = updatedAt;
        lateEntries = late;
      }
    }
    const preparedEntries = [...retainedContextPrefix, ...expectedPersistedEntries];
    const prepared = new SessionManagerSuffixPersistence(this.cwd, undefined, preparedEntries);
    prepared.ownTranscriptEntries([
      ...prepared.fileEntries,
      ...prepared.opaqueFileEntries.map((entry) => entry.record),
    ]);
    const restoreOmittedParentAncestry = (
      source: SessionManagerSuffixPersistence,
      destination: SessionManagerSuffixPersistence,
    ): void => {
      for (const [id, parentId] of source.opaqueParentsById) {
        if (!destination.byId.has(id) && !destination.opaqueParentsById.has(id)) {
          destination.opaqueParentsById.set(id, parentId);
        }
      }
    };
    restoreOmittedParentAncestry(this, prepared);
    prepared.leafId = this.leafId;
    prepared.appendParentId = this.appendParentId;
    prepared.appendMode = this.appendMode;
    let removeStart: number | undefined;
    const removedEntries: SessionEntry[] = [];
    for (let index = 1; index < prepared.fileEntries.length; index += 1) {
      const entry = prepared.fileEntries[index];
      if (isIndexedSessionEntry(entry) && removableEntryIds.has(entry.id)) {
        removeStart ??= index;
        removedEntries.push(entry);
      }
    }
    if (removedEntries.length !== removableEntryIds.size) {
      throw new SqliteTranscriptMutationConflictError(this.sessionId);
    }
    if (removeStart === undefined) {
      return 0;
    }
    const localPersistedPrefixLength =
      removeStart + prepared.opaqueFileEntries.filter((entry) => entry.index < removeStart).length;
    const preparedSuffixOffset = retainedContextPrefix.length;
    const persistedPrefixLength = useFullTranscriptFallback
      ? 0
      : (persistedSuffixStartSeq ?? Math.max(0, localPersistedPrefixLength - preparedSuffixOffset));
    const persistedBoundaryCount = this.persistedBoundaryCount;
    const removedBoundaryCount = removedEntries.filter(
      (entry) => entry.type === "compaction" || entry.type === "reset",
    ).length;
    const removedParentById = new Map(
      removedEntries.map((entry) => [entry.id, entry.parentId] as const),
    );
    const removedEntryIds = new Set(removableEntryIds);
    for (let index = removeStart; index < prepared.fileEntries.length; index += 1) {
      const entry = prepared.fileEntries[index];
      if (
        isIndexedSessionEntry(entry) &&
        entry.type === "label" &&
        removedEntryIds.has(entry.targetId)
      ) {
        removedEntryIds.add(entry.id);
        removedParentById.set(entry.id, entry.parentId);
      }
    }
    for (let index = prepared.fileEntries.length - 1; index >= removeStart; index -= 1) {
      const entry = prepared.fileEntries[index];
      if (!isIndexedSessionEntry(entry) || !removedEntryIds.has(entry.id)) {
        continue;
      }
      for (const opaqueEntry of prepared.opaqueFileEntries) {
        if (opaqueEntry.index > index) {
          opaqueEntry.index--;
        }
      }
      prepared.fileEntries.splice(index, 1);
    }

    const resolveRetainedParentId = (parentId: string | null): string | null => {
      const seen = new Set<string>();
      let currentId = parentId;
      while (currentId && removedParentById.has(currentId) && !seen.has(currentId)) {
        seen.add(currentId);
        currentId = removedParentById.get(currentId) ?? null;
      }
      return currentId;
    };
    const replacementParentId = resolveRetainedParentId(removedEntries[0]?.parentId ?? null);
    prepared.fileEntries = prepared.fileEntries.map((entry) => {
      if (!isIndexedSessionEntry(entry)) {
        return entry;
      }
      const parentId = resolveRetainedParentId(entry.parentId);
      return parentId === entry.parentId ? entry : { ...entry, parentId };
    });
    prepared.opaqueFileEntries = prepared.opaqueFileEntries.map((opaqueEntry) => {
      if (!isRecord(opaqueEntry.record)) {
        return opaqueEntry;
      }
      const record = opaqueEntry.record;
      const parentId =
        record.parentId === null || typeof record.parentId === "string"
          ? resolveRetainedParentId(record.parentId)
          : undefined;
      const leafEntry = parseOpaqueLeafEntry(record);
      const targetId = leafEntry ? resolveRetainedParentId(leafEntry.targetId) : undefined;
      const appendParentId =
        leafEntry?.appendParentId !== undefined
          ? resolveRetainedParentId(leafEntry.appendParentId)
          : undefined;
      if (
        (parentId === undefined || parentId === record.parentId) &&
        (targetId === undefined || targetId === leafEntry?.targetId) &&
        (appendParentId === undefined || appendParentId === leafEntry?.appendParentId)
      ) {
        return opaqueEntry;
      }
      return {
        ...opaqueEntry,
        record: {
          ...record,
          ...(parentId !== undefined ? { parentId } : {}),
          ...(targetId !== undefined ? { targetId } : {}),
          ...(appendParentId !== undefined ? { appendParentId } : {}),
        },
      };
    });

    prepared.clampOpaqueFileEntryIndexes();
    prepared.buildIndex();
    restoreOmittedParentAncestry(this, prepared);
    const preservedResult = [...activeBranch.slice(candidateRemoveStart), ...lateEntries].findLast(
      (entry) =>
        !removedEntryIds.has(entry.id) &&
        ((entry.type === "custom" &&
          entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE) ||
          isBackgroundEntry(entry)),
    );
    prepared.leafId = preservedResult?.id ?? replacementParentId;
    prepared.appendParentId = prepared.leafId;
    const events = prepared.getPersistedFileEntries(prepared.appendMode);
    const suffixEvents = preparedSuffixOffset > 0 ? events.slice(preparedSuffixOffset) : events;
    const incrementalPlanningBytes = [...expectedPersistedEntries, ...suffixEvents].reduce<number>(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event), "utf8"),
      0,
    );
    if (
      !this.boundedContextIncomplete &&
      (expectedPersistedEntries.length + suffixEvents.length > SYNC_REBUILD_MAX_ROWS ||
        incrementalPlanningBytes > SYNC_REBUILD_MAX_BYTES)
    ) {
      expectedPersistedEntries = lateEntries.length > 0 ? preparedEntries : currentEntries;
      useFullTranscriptFallback = true;
    }
    const replacementEvents = useFullTranscriptFallback
      ? events.map(restoreCustomData)
      : suffixEvents;
    const adoptPrepared = (version?: typeof this.transcriptVersion) => {
      this.fileEntries = prepared.fileEntries.map(restoreCustomData);
      this.pendingWritableTranscriptEntries = prepared.pendingWritableTranscriptEntries;
      this.opaqueFileEntries = prepared.opaqueFileEntries;
      this.buildIndex();
      restoreOmittedParentAncestry(prepared, this);
      this.leafId = prepared.leafId;
      this.appendParentId = prepared.appendParentId;
      this.appendMode = prepared.appendMode;
      this.pendingDeliberateAppend = prepared.pendingDeliberateAppend;
      this.boundedContextIncomplete = Boolean(this.boundedContextLimits && this.persistenceTarget);
      this.persistedBoundaryCount =
        persistedBoundaryCount === undefined
          ? undefined
          : Math.max(0, persistedBoundaryCount - removedBoundaryCount);
      this.persistedSuffixStartSeq = this.boundedContextIncomplete
        ? retainedContextPrefix.length > 0
          ? this.persistedSuffixStartSeq
          : persistedSuffixStartSeq
        : undefined;
      this.transcriptVersion = version;
      this.transcriptMutationAt = version?.updatedAt;
    };
    if (this.persistenceTarget) {
      const replacementTarget = this.persistenceTarget;
      const args: SessionMaintenanceOperations["session.transcript.replaceSuffix"]["input"]["args"] =
        [
          expectedPersistedEntries,
          replacementEvents,
          useFullTranscriptFallback ? 0 : persistedPrefixLength,
          expectedMutationAt,
          persistedSuffixStartSeq !== undefined && !useFullTranscriptFallback,
          useFullTranscriptFallback ? [] : retainedCustomDataIds,
        ];
      const replaced = yield* sessionPersistenceStep(
        () =>
          replaceTranscriptSuffixEventsSync(
            replacementTarget,
            args[0],
            args[1],
            args[2],
            args[3],
            adoptPrepared,
            args[4],
            args[5],
          ),
        worker
          ? async () => {
              const result = await worker.replace(args);
              if (result.replaced) {
                adoptPrepared(result.version);
              }
              return result.replaced;
            }
          : undefined,
      );
      if (!replaced) {
        throw new SqliteTranscriptMutationConflictError(this.sessionId);
      }
    } else {
      adoptPrepared();
    }
    return removedEntries.length;
  }
}

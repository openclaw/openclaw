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
import {
  countAppendedTranscriptRows,
  sameSessionTranscriptContextVersion,
} from "../../config/sessions/session-transcript-context-version.js";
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
import { withSessionManagerWrite } from "./session-manager-write-admission.js";
import {
  runSessionPersistenceAsync,
  runSessionPersistenceSync,
  sessionPersistenceStep,
  type SessionPersistenceStep,
} from "./session-persistence-operation.js";

type TrailingEntriesOptions = { preserveTrailing?: (entry: SessionEntry) => boolean };
type TrailingEntriesTrim = {
  predicate: (entry: SessionEntry) => boolean;
  options?: TrailingEntriesOptions & { noticeIds?: ReadonlySet<string> };
};

function selectTrailingEntries(
  branch: readonly SessionEntry[],
  predicate: (entry: SessionEntry) => boolean,
  options: TrailingEntriesOptions | undefined,
): { removeStart: number; preservedStart: number } {
  let preservedStart = branch.length;
  while (preservedStart > 0) {
    const entry = branch[preservedStart - 1];
    if (!entry || !options?.preserveTrailing?.(entry)) {
      break;
    }
    preservedStart -= 1;
  }
  let removeStart = preservedStart;
  while (removeStart > 0) {
    const entry = branch[removeStart - 1];
    if (!entry || !predicate(entry)) {
      break;
    }
    removeStart -= 1;
  }
  return { removeStart, preservedStart };
}

function isCustomNotice(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "custom")
  );
}

export class SessionManagerSuffixPersistence extends SessionManagerPersistence {
  /** @deprecated Await removeTrailingEntriesAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  removeTrailingEntries(
    predicate: (entry: SessionEntry) => boolean,
    options?: TrailingEntriesOptions,
  ): number {
    prepareSessionManagerSync("removeTrailingEntries", this.persistenceTarget, this);
    return runSessionPersistenceSync(this.prepareTrailingEntriesRemoval(predicate, options));
  }

  async removeTrailingEntriesAsync(
    predicate: (entry: SessionEntry) => boolean,
    options?: TrailingEntriesOptions,
  ): Promise<number> {
    return withSessionManagerWrite(this, async (admission) => {
      if (!admission) {
        return runSessionPersistenceSync(this.prepareTrailingEntriesRemoval(predicate, options));
      }
      const assertNavigation = this.captureTranscriptNavigationAssertion();
      const trim = (await this.adoptLateNotices(predicate, options, () => {
        admission.assertCurrent();
        this.assertTranscriptWriteActive();
        assertNavigation();
      })) ?? { predicate, options };
      const target = this.persistenceTarget!;
      const identity = { ...target };
      const version = this.transcriptVersion;
      const assertOwned = captureOwnedTranscriptWriteAssertion(identity);
      const assertCurrent = () => {
        admission.assertCurrent();
        this.assertTranscriptWriteActive();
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
            this.prepareTrailingEntriesRemoval(trim.predicate, trim.options, {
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

  /**
   * Custom notices, such as a background command's exit, can commit after this view loaded.
   * Select the trim from the caller's view, then reload so the notices survive it. Any other
   * change returns undefined and stays stale, so the commit check still rejects the trim.
   */
  private async adoptLateNotices(
    predicate: (entry: SessionEntry) => boolean,
    options: TrailingEntriesOptions | undefined,
    assertCurrent: () => void,
  ): Promise<TrailingEntriesTrim | undefined> {
    const target = this.persistenceTarget;
    const loaded = this.transcriptVersion;
    if (
      !target ||
      !loaded ||
      loaded.rawSeq === null ||
      loaded.updatedAt !== this.transcriptMutationAt ||
      this.pendingDeliberateAppend ||
      this.appendMode ||
      this.leafId !== this.appendParentId
    ) {
      return undefined;
    }
    const reader = prepareSessionManagerHydration(target, { lane: sessionStoreLane });
    const read = async (request: SessionTranscriptMaintenanceRead) => {
      const facts = await reader.readMaintenance(request);
      reader.assertCurrent();
      assertCurrent();
      return facts;
    };
    const { version } = await read({ operation: "version" });
    const appended = version && countAppendedTranscriptRows(loaded, version);
    if (!version || !appended) {
      return undefined;
    }
    const { events } = await read({
      operation: "suffix",
      startSeq: loaded.rawSeq + 1,
      maxBytes: SYNC_REBUILD_MAX_BYTES,
      maxEvents: SYNC_REBUILD_MAX_ROWS,
      retainedCustomDataIds: [],
    });
    if (events?.length !== appended) {
      return undefined;
    }
    const noticeIds = new Set<string>();
    let parentId = this.leafId;
    for (const event of events) {
      if (
        !isIndexedSessionEntry(event) ||
        !isCustomNotice(event) ||
        event.appendMode === "side" ||
        event.parentId !== parentId
      ) {
        return undefined;
      }
      noticeIds.add(event.id);
      parentId = event.id;
    }
    const branch = this.getBranch();
    const { removeStart, preservedStart } = selectTrailingEntries(branch, predicate, options);
    const removedIds = new Set(branch.slice(removeStart, preservedStart).map((entry) => entry.id));
    if (removedIds.size === 0) {
      return undefined;
    }
    if (removeStart === 0 && this.boundedContextIncomplete) {
      throw new RangeError("Bounded transcript cleanup cannot cross the hydrated removal window");
    }
    await this.reloadPersistedTranscriptAsync();
    assertCurrent();
    if (
      !sameSessionTranscriptContextVersion(this.transcriptVersion, version) ||
      [...removedIds].some((id) => !this.byId.has(id))
    ) {
      throw new Error(
        `SQLite transcript changed while preparing suffix removal for ${this.sessionId}`,
      );
    }
    return {
      predicate: (entry) => removedIds.has(entry.id),
      options: {
        preserveTrailing: (entry) =>
          noticeIds.has(entry.id) || options?.preserveTrailing?.(entry) === true,
        noticeIds,
      },
    };
  }

  private *prepareTrailingEntriesRemoval(
    predicate: TrailingEntriesTrim["predicate"],
    options?: TrailingEntriesTrim["options"],
    worker?: {
      read(request: SessionTranscriptMaintenanceRead): Promise<SessionTranscriptMaintenanceFacts>;
      replace(
        args: SessionMaintenanceOperations["session.transcript.replaceSuffix"]["input"]["args"],
      ): Promise<SessionMaintenanceOperations["session.transcript.replaceSuffix"]["output"]>;
    },
  ): Generator<SessionPersistenceStep, number, void> {
    this.assertTranscriptWriteActive();
    const activeBranch = this.getBranch();
    const { removeStart: candidateRemoveStart, preservedStart: candidatePreservedStart } =
      selectTrailingEntries(activeBranch, predicate, options);
    const removableEntryIds = new Set(
      activeBranch.slice(candidateRemoveStart, candidatePreservedStart).map((entry) => entry.id),
    );
    if (candidateRemoveStart === candidatePreservedStart) {
      return 0;
    }
    if (
      this.boundedContextIncomplete &&
      candidateRemoveStart === 0 &&
      this.persistenceTarget &&
      this.persistedSuffixStartSeq !== undefined
    ) {
      const target = this.persistenceTarget;
      const beforeSeq = this.persistedSuffixStartSeq;
      const previous = yield* sessionPersistenceStep(
        () => readPreviousIndexedTranscriptEventSync(target, beforeSeq)?.event,
        worker
          ? async () => (await worker.read({ operation: "previous", beforeSeq })).previous
          : undefined,
      );
      // SAFETY: Indexed SQLite transcript rows deserialize to the persisted SessionEntry union.
      const previousEntry = previous as SessionEntry | undefined;
      if (previousEntry && predicate(previousEntry)) {
        throw new RangeError("Bounded transcript cleanup cannot cross the hydrated removal window");
      }
    }
    const candidate = activeBranch[candidateRemoveStart];
    const target = this.persistenceTarget;
    const candidateSeq =
      target && isIndexedSessionEntry(candidate)
        ? yield* sessionPersistenceStep(
            () =>
              readTranscriptIdentityByEventId(
                openOpenClawAgentDatabase(
                  toDatabaseOptions(resolveSqliteTranscriptReadScope(target)),
                ),
                target.sessionId,
                candidate.id,
              )?.seq,
            worker
              ? async () =>
                  (await worker.read({ operation: "identity", eventId: candidate.id })).seq
              : undefined,
          )
        : undefined;
    const persistedSuffixStartSeq = candidateSeq ?? this.persistedSuffixStartSeq;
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
      throw new Error(`SQLite session changed before trimming ${this.sessionId}`);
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
    const preservedLeaf = activeBranch
      .slice(candidatePreservedStart)
      .findLast(
        (entry) =>
          options?.noticeIds?.has(entry.id) ||
          (entry.type === "custom" &&
            entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE) ||
          (entry.type === "message" && isPendingBackgroundResultMessage(entry.message)),
      );
    prepared.leafId = preservedLeaf?.id ?? replacementParentId;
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
      expectedPersistedEntries = currentEntries;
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
          this.transcriptMutationAt,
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
        throw new Error(`SQLite session changed before trimming ${this.sessionId}`);
      }
    } else {
      adoptPrepared();
    }
    return removedEntries.length;
  }
}

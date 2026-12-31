import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { selectUnseenImageEntries } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import {
  collectImageOmissions,
  readImageOmissions,
} from "../../../packages/agent-core/src/harness/session/image-omission.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import {
  observeSessionTranscriptDatabase,
  readObservedSessionTranscriptDatabase,
} from "../../config/sessions/prepared-session-store.js";
import { readSessionTranscriptBoundedActiveContextCore } from "../../config/sessions/session-accessor.sqlite-active-context.js";
import type {
  SessionTranscriptBoundedActiveContext,
  SessionTranscriptContextVersion,
} from "../../config/sessions/session-accessor.sqlite-contract.js";
import { resolveSqliteTranscriptReadScope } from "../../config/sessions/session-accessor.sqlite-read-scope.js";
import { loadTranscriptReadSnapshotSync } from "../../config/sessions/session-accessor.sqlite-read.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import {
  readSessionActorTranscriptReplica,
  readSessionActorTranscriptStateFromReplica,
} from "../../config/sessions/session-actor-replica.js";
import { sessionActorTranscriptExtends } from "../../config/sessions/session-actor-transcript-replica.js";
import { MAX_LOADED_HISTORY_RATIO } from "../../config/sessions/session-bounded-context-selection.js";
import { assertCurrentSessionTranscriptHeader } from "../../config/sessions/session-entry-codec.js";
import { hasCompleteSessionTranscriptNavigation } from "../../config/sessions/session-entry-navigation.js";
import type { SessionTranscriptContextSelection } from "../../config/sessions/session-history-read.types.js";
import {
  continuesSessionTranscriptSelection,
  sameSessionTranscriptContextVersion,
} from "../../config/sessions/session-transcript-context-version.js";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import {
  cloneTranscriptView,
  freezeTranscriptEvents,
} from "../../config/sessions/transcript-snapshot.js";
import {
  captureSessionTranscriptTargetBinding,
  sameSessionTranscriptTargetBinding,
} from "../../config/sessions/transcript-target-binding.js";
import type { SessionEntry as SessionMetadata } from "../../config/sessions/types.js";
import { CURRENT_SESSION_VERSION } from "../../config/sessions/version.js";
import { materializeErrorStack } from "../../infra/error-graph-internal.js";
import { countImageBytes, measureEntryBytes, planImageOmissions } from "./image-omission.js";
import {
  buildSessionTree,
  isIndexedSessionEntry,
  migrateToCurrentVersion,
  parseOpaqueLeafEntry,
  parseParentLinkedOpaqueEntry,
  prepareSessionManagerEntries,
  prepareSessionManagerBoundedIndexes,
  ownSessionTranscriptEntries,
  type PendingWritableTranscriptEntries,
  interleaveSessionFileEntries,
  clampOpaqueSessionEntryIndexes,
  collectSessionEntryChildren,
  reuseResidentSessionEntryStrings,
} from "./session-manager-codec.js";
import { createManagedSessionId, generateSessionEntryId } from "./session-manager-id.js";
import {
  prepareSessionManagerSync,
  captureSessionManagerIncognitoBinding,
  installSessionManagerIncognitoBinding,
  observeSessionManagerMemoryTarget,
} from "./session-manager-incognito-scope.js";
import { SessionManagerNavigation } from "./session-manager-navigation.js";
import { readSessionManagerReload } from "./session-manager-reload.kernel.js";
import type {
  FileEntry,
  NewSessionOptions,
  SessionEntry,
  SessionHeader,
  SessionInfoEntry,
  SessionTreeNode,
  SessionLeafControl,
} from "./session-manager-types.js";
import type {
  CacheTtlContext,
  SessionManagerPersistenceTarget,
  SessionManagerBoundedContextLimits,
  PreparedSessionTranscriptReload,
  SessionManagerBoundedContext,
  SessionManagerBoundedView,
} from "./session-manager-view-types.js";
import {
  sessionManagerReadCacheTtlTimestamp,
  sessionManagerReadPromptHistory,
  sessionManagerReadTranscriptBranch,
  sessionManagerReadTranscriptEntry,
} from "./session-manager-view-types.js";

function matchesCacheTtlContext(
  data: { provider?: unknown; modelId?: unknown } | undefined,
  context: CacheTtlContext | undefined,
): boolean {
  return (
    !context ||
    (["provider", "modelId"] as const).every((key) => {
      const expected = normalizeOptionalLowercaseString(context[key]);
      return !expected || normalizeOptionalLowercaseString(data?.[key]) === expected;
    })
  );
}

/** @internal Fresh payload adoption and metadata consumption share one history admission. */
export const sessionManagerReloadTranscriptCohort = Symbol.for(
  "openclaw.session-manager.reload-transcript-cohort",
);

/** @internal Initial hydration and its synchronous replay decision share one admission. */
export const sessionManagerOpenTranscriptCohort = Symbol.for(
  "openclaw.session-manager.open-transcript-cohort",
);

/** @internal Compaction planning retains its transcript and metadata from one read snapshot. */

/** @internal The owner that opened this view drops its loaded transcript once its turn has settled. */
export const sessionManagerReleaseTranscript = Symbol.for(
  "openclaw.session-manager.release-transcript",
);

type CommittedAppendSelection = {
  expectedMutationAt: number | null;
  expectedEntryId: string;
  admittedUserId: string;
};

export class SessionManagerCore extends SessionManagerNavigation {
  protected sessionId = "";
  protected transcriptVersion: SessionTranscriptContextVersion | undefined;
  protected transcriptViewFailure: Error | undefined;
  protected hydrationRevision = 0;
  protected cwd: string;
  protected pendingWritableTranscriptEntries: PendingWritableTranscriptEntries = new Map();
  protected boundedParentIds = new Map<string, string | null>();
  protected cacheTtlProjectionPrefixes: SessionTranscriptBoundedActiveContext["cacheTtlProjectionPrefixes"];
  protected persistenceTarget: SessionManagerPersistenceTarget | undefined;
  protected persistenceHeaderPending = false;
  protected boundedContextLimits: SessionManagerBoundedContextLimits | undefined;
  protected boundedContextIncomplete = false;
  protected boundedHistoryTruncated = false;
  protected replacedMessagesOmitted: SessionManagerBoundedView["omittedReplacedMessages"];
  protected historyGuardDropped = false;
  private historyGuardSnapshot?: {
    entries: FileEntry[];
    bytes: number;
    events: number;
    leafId: string | undefined;
    boundaryId: string | undefined;
  };
  protected persistedBoundaryCount: number | undefined;
  protected persistedSuffixStartSeq: number | undefined;
  protected transcriptMutationAt: number | null | undefined;
  private reusableTranscriptVersion: SessionTranscriptContextVersion | undefined;

  constructor(
    cwd: string,
    persistenceTarget?: SessionManagerPersistenceTarget,
    loadedEntries?: readonly unknown[],
    boundedContext?: SessionManagerBoundedContext,
    version?: SessionTranscriptContextVersion,
  ) {
    super();
    this.cwd = cwd;
    this.persistenceTarget = persistenceTarget;
    this.boundedContextLimits = boundedContext?.limits;
    this.boundedContextIncomplete = boundedContext !== undefined;
    this.persistedBoundaryCount = boundedContext?.boundaryCount;
    this.persistedSuffixStartSeq = boundedContext?.persistedSuffixStartSeq;
    this.transcriptMutationAt =
      boundedContext !== undefined ? boundedContext.transcriptMutationAt : version?.updatedAt;
    this.transcriptVersion = version ?? boundedContext?.version;
    if (persistenceTarget || loadedEntries) {
      this.setLoadedSessionTarget(persistenceTarget, loadedEntries ?? [], boundedContext, version);
      installSessionManagerIncognitoBinding(
        this,
        captureSessionManagerIncognitoBinding(persistenceTarget),
      );
    } else {
      this.newSession();
    }
  }

  getTranscriptSnapshotVersion(): Readonly<SessionTranscriptContextVersion> | undefined {
    return this.transcriptVersion;
  }

  /** @deprecated Await setSessionTargetAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  setSessionTarget(target: SessionTranscriptRuntimeTarget): void {
    prepareSessionManagerSync("setSessionTarget", target, this);
    this.setSessionTargetSync(target);
  }

  protected static prepareSyncRead(source: SessionTranscriptRuntimeTarget) {
    const target = captureSessionTranscriptTargetBinding(source);
    const resolvedScope = resolveSqliteTranscriptReadScope(target);
    if (resolvedScope.path) {
      observeSessionTranscriptDatabase(target, resolvedScope.path);
    }
    return {
      target,
      read: () => loadTranscriptReadSnapshotSync(target, { resolvedScope }),
      readBounded: (limits: SessionTranscriptContextSelection) =>
        readSessionTranscriptBoundedActiveContextCore(target, { ...limits, resolvedScope }),
    };
  }

  protected setSessionTargetSync(target: SessionTranscriptRuntimeTarget): void {
    this.assertTranscriptViewAvailable();
    this.hydrationRevision++;
    const hydration = SessionManagerCore.prepareSyncRead(target);
    const bounded = this.boundedContextLimits
      ? hydration.readBounded(this.boundedContextLimits)
      : undefined;
    const snapshot = bounded ?? hydration.read();
    const entries = snapshot.events as FileEntry[];
    this.boundedContextIncomplete = bounded !== undefined;
    this.persistedBoundaryCount = bounded?.boundaryCount;
    this.persistedSuffixStartSeq = bounded?.persistedSuffixStartSeq;
    this.transcriptMutationAt =
      bounded !== undefined ? bounded.transcriptMutationAt : snapshot.version.updatedAt;
    const header = entries.find(
      (entry) => typeof entry === "object" && entry !== null && entry.type === "session",
    );
    this.setLoadedSessionTarget(hydration.target, entries, bounded, snapshot.version);
    if (header?.cwd) {
      this.cwd = header.cwd;
    }
  }

  protected ensureCompletePersistedHistory(): void {
    this.assertTranscriptViewAvailable();
    if (!this.persistenceTarget || !this.boundedContextIncomplete) {
      return;
    }
    const limits = this.boundedContextLimits;
    this.boundedContextLimits = undefined;
    this.setSessionTargetSync(this.persistenceTarget);
    this.boundedContextLimits = limits;
  }

  protected setLoadedSessionTarget(
    target: SessionManagerPersistenceTarget | undefined,
    entries: readonly unknown[],
    bounded?: SessionManagerBoundedView,
    version?: SessionTranscriptContextVersion,
  ): void {
    this.assertTranscriptViewAvailable();
    this.transcriptVersion = version ?? bounded?.version;
    this.boundedHistoryTruncated = bounded?.truncated === true;
    this.replacedMessagesOmitted = bounded?.omittedReplacedMessages;
    this.historyGuardDropped = bounded?.omittedAfterBoundary === true;
    this.historyGuardSnapshot = undefined;
    this.reusableTranscriptVersion = undefined;
    this.cacheTtlProjectionPrefixes = undefined;
    this.boundedFirstKeptById.clear();
    this.boundedParentIds.clear();
    const partitioned = prepareSessionManagerEntries(entries);
    if (partitioned.fileEntries.length === 0 && partitioned.opaqueEntries.length === 0) {
      this.persistenceTarget = target ? captureSessionTranscriptTargetBinding(target) : undefined;
      this.initializeSession({ id: target?.sessionId });
      this.persistenceHeaderPending = target !== undefined;
      return;
    }
    const header = partitioned.fileEntries.find((entry) => entry.type === "session");
    if (target) {
      assertCurrentSessionTranscriptHeader(header);
    }
    this.persistenceHeaderPending = false;
    this.persistenceTarget = target ? captureSessionTranscriptTargetBinding(target) : undefined;
    this.fileEntries = partitioned.fileEntries;
    this.opaqueFileEntries = partitioned.opaqueEntries;
    this.pendingWritableTranscriptEntries = partitioned.pendingWritableTranscriptEntries;
    // The persistence target is the canonical identity. A legacy header id that drifted from its
    // session row must not leak into reply operations, or settlement sees a phantom rotation.
    const targetSessionId = target?.sessionId.trim() ? target.sessionId : undefined;
    this.sessionId = targetSessionId ?? header?.id ?? createManagedSessionId();
    this.migrated = migrateToCurrentVersion(
      this.fileEntries,
      partitioned.fileEntriesByOriginalIndex,
    );
    this.buildIndex();
    if (bounded) {
      this.boundedParentIds = new Map(bounded.parents);
      for (const [id, parentId] of bounded.opaqueParents) {
        this.opaqueParentsById.set(id, parentId);
      }
      this.adoptSelectedTranscriptPath(bounded.activeLeafEntryId, bounded.parents);
      Object.assign(
        this,
        prepareSessionManagerBoundedIndexes(
          bounded,
          partitioned.fileEntriesByOriginalIndex,
          () => this[sessionManagerReadTranscriptBranch](),
          this.byId,
        ),
      );
      const branch = this[sessionManagerReadTranscriptBranch]();
      if (
        bounded.serializedBytes !== undefined &&
        !branch.some((entry) => entry.type === "compaction" || entry.type === "reset")
      ) {
        this.historyGuardSnapshot = {
          entries: this.fileEntries,
          bytes: bounded.serializedBytes,
          events: entries.filter(
            (entry) =>
              !(
                typeof entry === "object" &&
                entry !== null &&
                "type" in entry &&
                entry.type === "session"
              ),
          ).length,
          leafId: branch.at(-1)?.id,
          boundaryId: branch.findLast(
            (entry) => entry.type === "compaction" || entry.type === "reset",
          )?.id,
        };
      }
    }
    if (
      isOwnedTranscriptPayload(entries) &&
      hasCompleteSessionTranscriptNavigation(entries, this.transcriptVersion, bounded)
    ) {
      this.reusableTranscriptVersion = this.transcriptVersion;
    }
  }

  protected captureTranscriptView() {
    this.assertTranscriptViewAvailable();
    return {
      sessionId: this.sessionId,
      transcriptVersion: this.transcriptVersion,
      persistenceHeaderPending: this.persistenceHeaderPending,
      migrated: this.migrated,
      fileEntries: this.fileEntries,
      pendingWritableTranscriptEntries: this.pendingWritableTranscriptEntries,
      opaqueFileEntries: this.opaqueFileEntries,
      byId: this.byId,
      opaqueParentsById: this.opaqueParentsById,
      logicalParentsById: this.logicalParentsById,
      invalidLeafControlIds: this.invalidLeafControlIds,
      labelsById: this.labelsById,
      labelTimestampsById: this.labelTimestampsById,
      boundedFirstKeptById: this.boundedFirstKeptById,
      boundedParentIds: this.boundedParentIds,
      cacheTtlProjectionPrefixes: this.cacheTtlProjectionPrefixes,
      boundedContextIncomplete: this.boundedContextIncomplete,
      boundedHistoryTruncated: this.boundedHistoryTruncated,
      replacedMessagesOmitted: this.replacedMessagesOmitted,
      historyGuardDropped: this.historyGuardDropped,
      historyGuardSnapshot: this.historyGuardSnapshot,
      boundedContextLimits: this.boundedContextLimits,
      persistedBoundaryCount: this.persistedBoundaryCount,
      persistedSuffixStartSeq: this.persistedSuffixStartSeq,
      transcriptMutationAt: this.transcriptMutationAt,
      leafId: this.leafId,
      appendParentId: this.appendParentId,
      appendMode: this.appendMode,
      pendingDeliberateAppend: this.pendingDeliberateAppend,
    };
  }

  protected cloneTranscriptView() {
    const { cacheTtlProjectionPrefixes, ...view } = this.captureTranscriptView();
    return {
      ...cloneTranscriptView(view),
      cacheTtlProjectionPrefixes: cacheTtlProjectionPrefixes?.map((prefix) =>
        Object.isFrozen(prefix.entries) ? prefix : cloneTranscriptView(prefix),
      ),
    };
  }

  /** @deprecated Await reloadPersistedTranscriptAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  reloadPersistedTranscript(): void {
    prepareSessionManagerSync("reloadPersistedTranscript", this.persistenceTarget, this);
    this.reloadPersistedTranscriptSync();
  }

  protected reloadPersistedTranscriptSync(): void {
    this.assertTranscriptViewAvailable();
    if (this.persistenceTarget) {
      const runtimeCwd = this.cwd;
      this.setSessionTargetSync(this.persistenceTarget);
      this.cwd = runtimeCwd;
    }
  }

  protected reloadPersistedTranscriptAfterAppend(
    expectedMutationAt: number | null,
    expectedEntryId: string,
    admittedUserId: string,
  ): void {
    if (!this.persistenceTarget) {
      return;
    }
    this.adoptPreparedTranscriptReload(
      readSessionManagerReload(this.persistenceTarget, this.boundedContextLimits, true),
      { expectedMutationAt, expectedEntryId, admittedUserId },
    );
  }

  protected adoptPreparedTranscriptReload(
    prepared: PreparedSessionTranscriptReload,
    append?: CommittedAppendSelection,
    target = this.persistenceTarget,
    priorVersion = this.transcriptVersion,
  ): void {
    if (!target) {
      return;
    }
    const { events, version } = prepared.snapshot;
    const bounded = prepared.kind === "bounded" ? prepared.snapshot : undefined;
    const mutationAt = bounded ? bounded.transcriptMutationAt : version.updatedAt;
    if (this.extendLoadedTranscript(prepared, target, priorVersion, append)) {
      this.transcriptVersion = version;
      this.transcriptMutationAt = mutationAt;
      this.reusableTranscriptVersion = version;
      return;
    }
    if (
      append &&
      mutationAt !== append.expectedMutationAt &&
      !events.some((entry) => isIndexedSessionEntry(entry) && entry.id === append.expectedEntryId)
    ) {
      throw new Error("SQLite transcript changed before adopting the committed append");
    }
    const candidate = new SessionManagerCore(this.cwd);
    candidate.boundedContextLimits = this.boundedContextLimits;
    candidate.boundedContextIncomplete = bounded !== undefined;
    candidate.persistedBoundaryCount = bounded?.boundaryCount;
    candidate.persistedSuffixStartSeq = bounded?.persistedSuffixStartSeq;
    candidate.transcriptMutationAt = mutationAt;
    candidate.setLoadedSessionTarget(target, events, bounded, version);
    if (append) {
      const activeBranch = candidate[sessionManagerReadTranscriptBranch]();
      const admittedUserIndex = activeBranch.findIndex(
        (entry) => entry.id === append.admittedUserId,
      );
      const activeBranchHasNewerUser =
        admittedUserIndex < 0 ||
        activeBranch
          .slice(admittedUserIndex + 1)
          .some((entry) => entry.type === "message" && entry.message.role === "user");
      if (activeBranchHasNewerUser) {
        candidate.adoptSelectedTranscriptPath(
          append.expectedEntryId,
          Array.from(candidate.byId, ([id, entry]) => [id, entry.parentId]),
        );
        candidate.reusableTranscriptVersion = undefined;
      }
    }
    reuseResidentSessionEntryStrings(
      candidate.fileEntries,
      this.byId,
      candidate.pendingWritableTranscriptEntries,
    );
    Object.assign(this, candidate.captureTranscriptView());
    this.persistenceTarget = candidate.persistenceTarget;
    this.reusableTranscriptVersion = candidate.reusableTranscriptVersion;
  }

  protected replacedMessagesSelection(): SessionTranscriptContextSelection | undefined {
    return (
      this.replacedMessagesOmitted &&
      this.boundedContextLimits && {
        ...this.boundedContextLimits,
        omitReplacedMessages: undefined,
        beforeRawSeq: this.replacedMessagesOmitted.beforeRawSeq,
      }
    );
  }

  protected restoreReplacedMessagesSync(into: SessionManagerCore = this): void {
    const selection = this.replacedMessagesSelection();
    if (this.persistenceTarget && selection) {
      into.addReplacedMessages(
        SessionManagerCore.prepareSyncRead(this.persistenceTarget).readBounded(selection),
      );
    }
  }

  protected addReplacedMessages(bounded: SessionTranscriptBoundedActiveContext): void {
    if (
      !continuesSessionTranscriptSelection(
        { version: this.transcriptVersion, lastEntryId: this.replacedMessagesOmitted?.lastEntryId },
        bounded,
      )
    ) {
      throw new Error(
        "The saved chat was rewritten or moved to another branch. Refresh the chat and try again.",
      );
    }
    const read = new SessionManagerCore(this.cwd);
    read.setLoadedSessionTarget(this.persistenceTarget, bounded.events, bounded, bounded.version);
    const loaded = new Set(this.fileEntries.map((entry) => entry.id));
    const added = read.fileEntries.filter((entry) => !loaded.has(entry.id));
    const before = new Map<string | undefined, FileEntry[]>();
    let next: string | undefined;
    for (const entry of read.fileEntries.toReversed()) {
      if (loaded.has(entry.id)) {
        next = entry.id;
      } else {
        const group = before.get(next) ?? [];
        group.push(entry);
        before.set(next, group);
      }
    }
    const fileEntries = this.fileEntries.flatMap((entry) => [
      ...(before.get(entry.id)?.toReversed() ?? []),
      entry,
    ]);
    const positions = new Map(fileEntries.map((entry, index) => [entry.id, index]));
    for (const opaque of this.opaqueFileEntries) {
      const following = this.fileEntries[opaque.index];
      opaque.index = following ? positions.get(following.id)! : fileEntries.length;
    }
    for (const entry of added) {
      const pending = read.pendingWritableTranscriptEntries;
      if (pending.has(entry)) {
        this.pendingWritableTranscriptEntries.set(entry, pending.get(entry));
      }
    }
    this.fileEntries = fileEntries;
    this.byId = new Map(
      fileEntries.flatMap((entry) =>
        entry.type !== "session" && (this.byId.has(entry.id) || read.byId.has(entry.id))
          ? [[entry.id, entry] as const]
          : [],
      ),
    );
    for (const entry of added) {
      if (entry.type !== "session") {
        this.opaqueParentsById.delete(entry.id);
      }
    }
    for (const key of ["opaqueParentsById", "logicalParentsById", "boundedParentIds"] as const) {
      this[key] = new Map([...this[key], ...read[key]]);
    }
    this.boundedFirstKeptById = new Map([
      ...this.boundedFirstKeptById,
      ...read.boundedFirstKeptById,
    ]);
    this.cacheTtlProjectionPrefixes = read.cacheTtlProjectionPrefixes;
    this.persistedSuffixStartSeq = bounded.persistedSuffixStartSeq;
    this.replacedMessagesOmitted = undefined;
  }

  private extendLoadedTranscript(
    prepared: PreparedSessionTranscriptReload,
    target: SessionManagerPersistenceTarget,
    prior: SessionTranscriptContextVersion | undefined,
    append: CommittedAppendSelection | undefined,
  ): boolean {
    const { events, version } = prepared.snapshot;
    const bounded = prepared.kind === "bounded" ? prepared.snapshot : undefined;
    const length = this.fileEntries.length;
    const count = events.length - length;
    const previousTail = events[length - 1];
    if (
      !prior ||
      prior !== this.reusableTranscriptVersion ||
      !hasCompleteSessionTranscriptNavigation(events, version, bounded) ||
      prior.generation === null ||
      prior.rawSeq === null ||
      prior.updatedAt === null ||
      version.rawSeq === null ||
      count < 0 ||
      count !== version.rawSeq - prior.rawSeq ||
      !sameSessionTranscriptTargetBinding(target, this.persistenceTarget) ||
      this.persistenceHeaderPending ||
      this.migrated ||
      this.pendingDeliberateAppend ||
      this.appendMode ||
      this.opaqueFileEntries.length ||
      this.opaqueParentsById.size ||
      bounded?.opaqueParents.size ||
      this.boundedContextIncomplete !== (bounded !== undefined) ||
      this.persistedSuffixStartSeq !== bounded?.persistedSuffixStartSeq ||
      this.persistedBoundaryCount !== bounded?.boundaryCount ||
      this.cacheTtlProjectionPrefixes?.length ||
      bounded?.cacheTtlProjectionPrefixes?.length ||
      this.boundedFirstKeptById.size !== (bounded?.firstKeptRanges.size ?? 0) ||
      !isIndexedSessionEntry(previousTail) ||
      previousTail.id !== this.leafId ||
      previousTail.id !== this.appendParentId ||
      (bounded && !bounded.parents.has(previousTail.id)) ||
      (bounded && bounded.parents.size !== this.boundedParentIds.size + count)
    ) {
      return false;
    }
    if (count === 0) {
      return !append && sameSessionTranscriptContextVersion(prior, version);
    }
    const actor = readSessionActorTranscriptStateFromReplica({
      path: readObservedSessionTranscriptDatabase(target) ?? target.storePath,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
    });
    if (
      !actor ||
      !sessionActorTranscriptExtends(readSessionActorTranscriptReplica(actor), prior, version)
    ) {
      return false;
    }
    const incoming = [events[0], ...events.slice(length)];
    const tail = prepareSessionManagerEntries(
      isOwnedTranscriptPayload(events) ? freezeTranscriptEvents(incoming) : incoming,
    );
    if (tail.fileEntries.length !== count + 1 || tail.fileEntries[0]?.type !== "session") {
      return false;
    }
    let parentId = this.appendParentId;
    let latestUserId =
      previousTail.type === "message" && previousTail.message.role === "user"
        ? previousTail.id
        : undefined;
    const ids = new Set<string>();
    const entries: SessionEntry[] = [];
    for (let index = 1; index < tail.fileEntries.length; index++) {
      const entry = tail.fileEntries[index]!;
      if (
        entry.type === "session" ||
        entry.type === "compaction" ||
        entry.type === "reset" ||
        entry.type === "branch_summary" ||
        entry.appendMode === "side" ||
        entry.parentId !== parentId ||
        (bounded && bounded.parents.get(entry.id) !== parentId) ||
        this.byId.has(entry.id) ||
        ids.has(entry.id) ||
        (entry.type === "label" && !this.byId.has(entry.targetId) && !ids.has(entry.targetId))
      ) {
        return false;
      }
      ids.add(entry.id);
      entries.push(entry);
      parentId = entry.id;
      if (entry.type === "message" && entry.message.role === "user") {
        latestUserId = entry.id;
      }
    }
    if (
      append &&
      (latestUserId !== append.admittedUserId ||
        ((bounded ? bounded.transcriptMutationAt : version.updatedAt) !==
          append.expectedMutationAt &&
          !ids.has(append.expectedEntryId) &&
          !this.byId.has(append.expectedEntryId)))
    ) {
      return false;
    }
    for (const entry of entries) {
      this.fileEntries.push(entry);
      this.appendCanonicalNavigationEntry(entry);
      if (bounded) {
        this.boundedParentIds.set(entry.id, entry.parentId);
        this.logicalParentsById.set(entry.id, entry.parentId);
      }
    }
    for (const [entry, source] of tail.pendingWritableTranscriptEntries) {
      if (entry !== tail.fileEntries[0]) {
        this.pendingWritableTranscriptEntries.set(entry, source);
      }
    }
    return true;
  }

  newSession(options?: NewSessionOptions): string | undefined {
    if (this.persistenceTarget) {
      throw new Error("Persisted session managers cannot change session identity in place");
    }
    return this.initializeSession(options);
  }

  private initializeSession(options?: NewSessionOptions): string | undefined {
    this.sessionId = options?.id ?? this.persistenceTarget?.sessionId ?? createManagedSessionId();
    this.migrated = false;
    const header: SessionHeader = {
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: this.sessionId,
      timestamp: new Date().toISOString(),
      cwd: this.cwd,
      parentSession: options?.parentSession,
    };
    this.fileEntries = [header];
    this.pendingWritableTranscriptEntries = new Map();
    this.opaqueFileEntries = [];
    this.clearNavigation();
    this.cacheTtlProjectionPrefixes = undefined;
    this.boundedFirstKeptById.clear();
    this.boundedParentIds.clear();
    this.pendingDeliberateAppend = false;
    return this.persistenceTarget ? this.sessionId : undefined;
  }

  protected resolveBranchTargetId(branchFromId: string): string | null | undefined {
    if (this.byId.has(branchFromId)) {
      return branchFromId;
    }
    return this.opaqueParentsById.has(branchFromId)
      ? this.resolveCanonicalParentId(branchFromId)
      : undefined;
  }

  protected clampOpaqueFileEntryIndexes(): void {
    clampOpaqueSessionEntryIndexes(this.opaqueFileEntries, this.fileEntries.length);
  }

  protected createLeafControl(
    parentId: string | null,
    appendParentId: string | null = this.appendParentId,
    appendMode?: "side",
  ): SessionLeafControl {
    return {
      type: "leaf",
      id: generateSessionEntryId(),
      parentId,
      timestamp: new Date().toISOString(),
      targetId: this.leafId,
      ...(appendParentId !== this.leafId ? { appendParentId } : {}),
      ...(appendMode ? { appendMode } : {}),
    };
  }

  protected rememberLeafControl(leafEntry: SessionLeafControl): void {
    this.opaqueFileEntries.push({ index: this.fileEntries.length, record: leafEntry });
    this.opaqueParentsById.set(leafEntry.id, leafEntry.targetId);
  }

  getSessionName(): string | undefined {
    this.assertTranscriptViewAvailable();
    const sessionInfo = this.fileEntries.findLast(
      (entry): entry is SessionInfoEntry =>
        entry.type === "session_info" && this.byId.has(entry.id),
    );
    return sessionInfo?.name?.trim() || undefined;
  }

  getChildren(parentId: string): SessionEntry[] {
    this.assertTranscriptViewAvailable();
    const children = collectSessionEntryChildren(this.byId.values(), parentId, (entry) =>
      this.normalizeEntryParent(entry),
    );
    return this.ownTranscriptEntries(children.map((entry) => this.byId.get(entry.id)))
      ? children.map((entry) => this.normalizeEntryParent(this.byId.get(entry.id)!))
      : children;
  }

  getLabel(id: string): string | undefined {
    this.assertTranscriptViewAvailable();
    return this.labelsById.get(id);
  }

  getBoundaryCount(): number {
    this.assertTranscriptViewAvailable();
    return (
      this.persistedBoundaryCount ??
      this.countBranchBoundaries(this[sessionManagerReadTranscriptBranch]())
    );
  }

  [sessionManagerReadPromptHistory]() {
    const entries = this[sessionManagerReadTranscriptBranch]();
    return {
      entries,
      historyBoundaryCount: this.persistedBoundaryCount ?? this.countBranchBoundaries(entries),
    };
  }

  private countBranchBoundaries(branch: readonly SessionEntry[]): number {
    let count = 0;
    for (const entry of branch) {
      if (entry.type === "compaction" || entry.type === "reset") {
        count++;
      }
    }
    return count;
  }

  startsAfterOmittedHistory(): boolean {
    const first = this[sessionManagerReadTranscriptBranch]()[0];
    return first !== undefined && (this.boundedParentIds.get(first.id) ?? null) !== null;
  }

  getHistoryGuardLimits(defaultLimits: { maxBytes: number; maxEvents: number }) {
    const limits = this.boundedContextLimits;
    return limits && !("compaction" in limits) ? limits : defaultLimits;
  }

  getHistoryGuardPressure(defaultLimits: { maxBytes: number; maxEvents: number }): {
    shouldCompact: boolean;
    historyDropped: boolean;
  } {
    const { maxBytes, maxEvents } = this.getHistoryGuardLimits(defaultLimits);
    const branch = this[sessionManagerReadTranscriptBranch]();
    const boundaryIndex = branch.findLastIndex(
      (entry) => entry.type === "compaction" || entry.type === "reset",
    );
    const boundaryCandidate = branch[boundaryIndex];
    const boundary =
      boundaryCandidate?.type === "compaction" || boundaryCandidate?.type === "reset"
        ? boundaryCandidate
        : undefined;
    const truncated =
      this.boundedHistoryTruncated &&
      (this.historyGuardDropped ||
        !boundary ||
        this.boundedFirstKeptById.get(boundary.id)?.truncated === true);
    const historyDropped = truncated || this.historyGuardDropped;
    const snapshot = this.historyGuardSnapshot;
    const previousLeaf = snapshot?.leafId;
    const previousIndex = previousLeaf
      ? branch.findIndex((entry) => entry.id === previousLeaf)
      : -1;
    let bytes: number;
    let events: number;
    let start: number;
    if (
      snapshot &&
      snapshot.entries === this.fileEntries &&
      snapshot.boundaryId === boundary?.id &&
      (previousIndex >= 0 || (!previousLeaf && branch.length === 0))
    ) {
      bytes = snapshot.bytes;
      events = snapshot.events;
      start = previousIndex + 1;
    } else {
      start = this.resolveLiveHistoryStart(branch);
      bytes = Buffer.byteLength(JSON.stringify(this.fileEntries[0] ?? {}), "utf8") + 1;
      events = 0;
    }
    bytes += this.countModelBytes(branch, start, this.resolveLiveHistoryStart(branch));
    events += branch.length - start;
    this.historyGuardSnapshot = {
      entries: this.fileEntries,
      bytes,
      events,
      leafId: branch.at(-1)?.id,
      boundaryId: boundary?.id,
    };
    const loadedBytes =
      bytes + this.countOmittedImageBytes(branch, this.resolveLiveHistoryStart(branch));
    return {
      shouldCompact:
        truncated ||
        bytes >= maxBytes * 0.8 ||
        loadedBytes >= maxBytes * MAX_LOADED_HISTORY_RATIO * 0.8 ||
        events >= maxEvents * 0.8,
      historyDropped,
    };
  }

  /** Whether a summary written in the background now would be ready before the guard compacts. */
  isNearHistoryGuard(defaultLimits: { maxBytes: number; maxEvents: number }): boolean {
    this.getHistoryGuardPressure(defaultLimits);
    const { maxBytes, maxEvents } = this.getHistoryGuardLimits(defaultLimits);
    const stored = this.historyGuardSnapshot;
    if (!stored) {
      return false;
    }
    const branch = this[sessionManagerReadTranscriptBranch]();
    const loadedBytes =
      stored.bytes + this.countOmittedImageBytes(branch, this.resolveLiveHistoryStart(branch));
    return (
      loadedBytes >= maxBytes * MAX_LOADED_HISTORY_RATIO * 0.7 ||
      ((stored.bytes >= maxBytes * 0.7 || stored.events >= maxEvents * 0.7) &&
        !this.planHistoryGuardImageOmissions(defaultLimits))
    );
  }

  /** Whether history kept from this entry on leaves enough room under the guard to go on. */
  fitsHistoryGuardFrom(entryId: string, defaultLimits: { maxBytes: number; maxEvents: number }) {
    const { maxBytes, maxEvents } = this.getHistoryGuardLimits(defaultLimits);
    const branch = this[sessionManagerReadTranscriptBranch]();
    const start = branch.findIndex((entry) => entry.id === entryId);
    const kept = start < 0 ? 0 : branch.length - start;
    if (kept === 0 || kept >= maxEvents / 2) {
      return false;
    }
    const bytes = this.countModelBytes(branch, start, start);
    return (
      bytes < maxBytes / 2 &&
      bytes + this.countOmittedImageBytes(branch, start) < (maxBytes * MAX_LOADED_HISTORY_RATIO) / 2
    );
  }

  private resolveLiveHistoryStart(branch: readonly Readonly<SessionEntry>[]): number {
    const boundaryIndex = branch.findLastIndex(
      (entry) => entry.type === "compaction" || entry.type === "reset",
    );
    const boundary = branch[boundaryIndex];
    const firstKeptIndex =
      boundary?.type === "compaction" || boundary?.type === "reset"
        ? branch.findIndex((entry) => entry.id === boundary.firstKeptEntryId)
        : -1;
    return firstKeptIndex >= 0 ? firstKeptIndex : Math.max(0, boundaryIndex);
  }

  private countModelBytes(
    branch: readonly Readonly<SessionEntry>[],
    start: number,
    liveStart: number,
  ): number {
    let bytes = 0;
    let live: Set<string> | undefined;
    for (const { id } of branch.slice(start)) {
      const entry = this.byId.get(id);
      bytes += measureEntryBytes(entry) + 1;
      for (const omission of readImageOmissions(entry)) {
        live ??= new Set(branch.slice(liveStart).map((candidate) => candidate.id));
        const target = live.has(omission.id) ? this.byId.get(omission.id) : undefined;
        bytes -=
          target?.type === "message" && countImageBytes(target.message) > 0
            ? omission.savedBytes
            : 0;
      }
    }
    return bytes;
  }

  /**
   * Earlier images whose omission alone brings the history well under the guard, so the
   * conversation can go on without a summary. Omitted images are still loaded with the history, so
   * a conversation that holds too many of them is summarized instead.
   */
  planHistoryGuardImageOmissions(defaultLimits: { maxBytes: number; maxEvents: number }) {
    const { historyDropped } = this.getHistoryGuardPressure(defaultLimits);
    const { maxBytes, maxEvents } = this.getHistoryGuardLimits(defaultLimits);
    const stored = this.historyGuardSnapshot;
    if (historyDropped || !stored || stored.events >= maxEvents * 0.7) {
      return undefined;
    }
    const branch = this[sessionManagerReadTranscriptBranch]();
    const live = branch.slice(this.resolveLiveHistoryStart(branch));
    const loadedBytes =
      stored.bytes + this.countOmittedImageBytes(branch, this.resolveLiveHistoryStart(branch));
    if (loadedBytes >= maxBytes * MAX_LOADED_HISTORY_RATIO * 0.8) {
      return undefined;
    }
    const omitted = new Set(collectImageOmissions(branch).keys());
    return planImageOmissions(live, omitted, stored.bytes - maxBytes * 0.4);
  }

  /**
   * Earlier images to leave out because the request itself is too large. Attached images are
   * stored as references, so their size shows only in the request.
   */
  planRequestImageOmissions(
    defaultLimits: { maxBytes: number; maxEvents: number },
    requestImageBytes: number,
    measureAttachedImages: (message: AgentMessage) => number,
  ) {
    const maxBytes = this.getHistoryGuardLimits(defaultLimits).maxBytes * MAX_LOADED_HISTORY_RATIO;
    if (requestImageBytes < maxBytes * 0.8) {
      return undefined;
    }
    const branch = this[sessionManagerReadTranscriptBranch]();
    const live = branch.slice(this.resolveLiveHistoryStart(branch));
    const omitted = new Set(collectImageOmissions(branch).keys());
    const plan = (targetBytes: number) =>
      planImageOmissions(live, omitted, requestImageBytes - targetBytes, measureAttachedImages);
    return plan(maxBytes * 0.4) ?? plan(maxBytes * 0.8 - 1);
  }

  private countOmittedImageBytes(branch: readonly SessionEntry[], start: number): number {
    const omitted = collectImageOmissions(branch);
    return omitted.size === 0
      ? 0
      : branch
          .slice(start)
          .reduce((total, { id }) => total + (omitted.get(id)?.savedBytes ?? 0), 0);
  }

  /**
   * Whether the stored size is over its limit mostly through a tool batch with images that the
   * model has not seen. Compacting would free little, and a summary cannot carry the images.
   */
  isHistoryGuardFilledByUnreadImages(defaultLimits: { maxBytes: number; maxEvents: number }) {
    const { shouldCompact, historyDropped } = this.getHistoryGuardPressure(defaultLimits);
    const { maxBytes, maxEvents } = this.getHistoryGuardLimits(defaultLimits);
    const stored = this.historyGuardSnapshot;
    if (!shouldCompact || historyDropped || !stored || stored.events >= maxEvents * 0.8) {
      return false;
    }
    const branch = this[sessionManagerReadTranscriptBranch]();
    const boundaryIndex = branch.findLastIndex(
      (entry) => entry.type === "compaction" || entry.type === "reset",
    );
    const boundary = branch[boundaryIndex];
    const firstKeptIndex =
      boundary?.type === "compaction" || boundary?.type === "reset"
        ? branch.findIndex((entry) => entry.id === boundary.firstKeptEntryId)
        : -1;
    const live = [
      ...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, boundaryIndex) : []),
      ...branch.slice(boundaryIndex + 1),
    ].filter((entry) => entry.type !== "compaction" && entry.type !== "reset");
    const kept = selectUnseenImageEntries(live);
    const keptBytes = kept.reduce(
      (bytes, entry) =>
        bytes + Buffer.byteLength(JSON.stringify(this.byId.get(entry.id)), "utf8") + 1,
      0,
    );
    return kept.length > 0 && stored.bytes - keptBytes < maxBytes * 0.4;
  }

  getHeader(): SessionHeader | null {
    this.assertTranscriptViewAvailable();
    this.ownTranscriptEntries([this.fileEntries.find((entry) => entry.type === "session")]);
    return this.fileEntries.find((entry) => entry.type === "session") ?? null;
  }

  getEntries(): SessionEntry[] {
    this.assertTranscriptViewAvailable();
    this.ownTranscriptEntries([...this.byId.values()]);
    return this.fileEntries
      .filter((entry): entry is SessionEntry => entry.type !== "session" && this.byId.has(entry.id))
      .map((entry) => this.normalizeEntryParent(entry));
  }

  [sessionManagerReadCacheTtlTimestamp](
    context?: CacheTtlContext,
    keepWarm?: SessionMetadata["promptCacheKeepWarm"],
  ): number | null {
    this.assertTranscriptViewAvailable();
    const touchedAt =
      keepWarm &&
      matchesCacheTtlContext({ provider: keepWarm.provider, modelId: keepWarm.model }, context) &&
      this.byId.has(keepWarm.anchorEntryId)
        ? keepWarm.lastPingAt
        : 0;
    for (let i = this.fileEntries.length - 1; i >= 0; i--) {
      const entry = this.fileEntries[i];
      if (
        entry?.type !== "custom" ||
        entry.customType !== "openclaw.cache-ttl" ||
        !this.byId.has(entry.id)
      ) {
        continue;
      }
      // SAFETY: The marker fields are read as unknown and checked before use.
      const data = entry.data as
        | { provider?: unknown; modelId?: unknown; timestamp?: unknown }
        | undefined;
      if (!matchesCacheTtlContext(data, context)) {
        continue;
      }
      const ts = data?.timestamp;
      if (typeof ts === "number" && ts && Number.isFinite(ts)) {
        return Math.max(ts, touchedAt);
      }
    }
    return null;
  }

  getTree(): SessionTreeNode[] {
    return buildSessionTree(
      this.getEntries(),
      this.labelsById,
      this.labelTimestampsById,
      (parentId) => this.resolveCanonicalParentId(parentId),
    );
  }

  getLeafId(): string | null {
    this.assertTranscriptViewAvailable();
    return this.leafId;
  }

  getLeafEntry(): SessionEntry | undefined {
    this.assertTranscriptViewAvailable();
    return this.leafId ? this.getEntry(this.leafId) : undefined;
  }

  getEntry(id: string): SessionEntry | undefined {
    this.assertTranscriptViewAvailable();
    this.ownTranscriptEntries([this.byId.get(id)]);
    const entry = this.byId.get(id);
    return entry ? this.normalizeEntryParent(entry) : undefined;
  }

  [sessionManagerReadTranscriptEntry](id: string): Readonly<SessionEntry> | undefined {
    this.assertTranscriptViewAvailable();
    const entry = this.byId.get(id);
    return entry ? this.normalizeEntryParent(entry) : undefined;
  }

  getAppendParentId(): string | null {
    this.assertTranscriptViewAvailable();
    return this.appendParentId;
  }

  getAppendMode(): "side" | undefined {
    this.assertTranscriptViewAvailable();
    return this.appendMode;
  }

  protected getPersistedFileEntries(leafAppendMode?: "side"): unknown[] {
    this.assertTranscriptViewAvailable();
    this.clampOpaqueFileEntryIndexes();
    const entries = interleaveSessionFileEntries(this.fileEntries, this.opaqueFileEntries);

    let persistedLeafId: string | null = null;
    let persistedAppendParentId: string | null = null;
    let rawTailId: string | null = null;
    for (const entry of entries) {
      const leafEntry = parseOpaqueLeafEntry(entry);
      if (leafEntry) {
        rawTailId = leafEntry.id;
        if (this.invalidLeafControlIds.has(leafEntry.id)) {
          continue;
        }
        const targetId = this.resolveOpaqueLeafTargetId(leafEntry.targetId);
        persistedLeafId = targetId;
        persistedAppendParentId =
          leafEntry.appendParentId === undefined
            ? targetId
            : this.resolveOpaqueAppendParentId(leafEntry.appendParentId);
        continue;
      }
      if (isIndexedSessionEntry(entry)) {
        persistedLeafId = entry.id;
        persistedAppendParentId = entry.id;
        rawTailId = entry.id;
        continue;
      }
      const opaqueLink = parseParentLinkedOpaqueEntry(entry);
      if (opaqueLink) {
        persistedAppendParentId = opaqueLink.id;
        rawTailId = opaqueLink.id;
      }
    }
    if (persistedLeafId !== this.leafId || persistedAppendParentId !== this.appendParentId) {
      const leafEntry = this.createLeafControl(rawTailId, this.appendParentId, leafAppendMode);
      this.rememberLeafControl(leafEntry);
      entries.push(leafEntry);
    }
    return entries;
  }

  getPersistedEntries(): unknown[] {
    const entries = this.getPersistedFileEntries();
    this.ownTranscriptEntries(entries);
    return entries;
  }

  protected ownTranscriptEntries(entries: readonly unknown[]): boolean {
    this.assertTranscriptViewAvailable();
    this.reusableTranscriptVersion = undefined;
    return ownSessionTranscriptEntries(entries, this.pendingWritableTranscriptEntries);
  }

  clearPreservedOpaqueFileEntries(): void {
    this.assertTranscriptViewAvailable();
    for (const { record } of this.opaqueFileEntries) {
      if (record && typeof record === "object") {
        this.pendingWritableTranscriptEntries.delete(record);
      }
    }
    this.opaqueFileEntries = [];
    this.opaqueParentsById.clear();
    this.invalidLeafControlIds.clear();
    this.appendParentId = null;
    this.appendMode = undefined;
    this.pendingDeliberateAppend = false;
  }

  protected invalidateTranscriptView(error: Error): void {
    this.transcriptViewFailure = error;
    this.transcriptVersion = undefined;
  }

  protected assertTranscriptViewAvailable(): void {
    if (this.transcriptViewFailure) {
      throw this.transcriptViewFailure;
    }
  }

  [sessionManagerReleaseTranscript](): void {
    this.historyGuardSnapshot = undefined;
    this.fileEntries = [];
    this.opaqueFileEntries = [];
    this.pendingWritableTranscriptEntries.clear();
    this.clearNavigation();
    this.boundedParentIds.clear();
    this.boundedFirstKeptById.clear();
    this.cacheTtlProjectionPrefixes = undefined;
    const error = new Error("Session transcript view was released when its turn ended");
    this.invalidateTranscriptView(error);
    materializeErrorStack(error);
  }

  override getBranch(fromId?: string): SessionEntry[] {
    const branch = this[sessionManagerReadTranscriptBranch](fromId);
    return this.ownTranscriptEntries(branch.map((entry) => this.byId.get(entry.id)))
      ? this[sessionManagerReadTranscriptBranch](fromId)
      : branch;
  }

  [sessionManagerReadTranscriptBranch](fromId?: string): SessionEntry[] {
    this.assertTranscriptViewAvailable();
    return super.getBranch(fromId);
  }

  isPersisted(): boolean {
    return this.persistenceTarget !== undefined;
  }

  getCwd(): string {
    return this.cwd;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionTarget(): SessionManagerPersistenceTarget | undefined {
    const target = this.persistenceTarget;
    if (!target) {
      return undefined;
    }
    const selected = { ...target, ...(target.env ? { env: { ...target.env } } : {}) };
    observeSessionManagerMemoryTarget(this, selected);
    return selected;
  }
}

import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  buildSessionContext as buildCoreSessionContext,
  iterateSessionContextEntries,
} from "../../../packages/agent-core/src/harness/session/session.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { prepareTranscriptRewriteSync } from "../../config/sessions/session-accessor.sqlite-branch-rewrite.js";
import type {
  SessionTranscriptBoundedActiveContext,
  SessionTranscriptContextVersion,
} from "../../config/sessions/session-accessor.sqlite-contract.js";
import {
  readSessionTranscriptContextMessages,
  readSessionTranscriptModelContext,
  type SessionModelContextLimits,
} from "../../config/sessions/session-accessor.sqlite-model-context.js";
import { loadTranscriptSuffixEventsBoundedSync } from "../../config/sessions/session-accessor.sqlite-suffix-read.js";
import { sanitizeTranscriptMessageForStorage } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import { appendTranscriptMessageSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.kernel.js";
import {
  assertCurrentSessionTranscriptHeader,
  findSessionTranscriptHeader,
} from "../../config/sessions/session-entry-codec.js";
import type {
  SessionModelContextForkFacts,
  SessionForkHistoryBudget,
  SessionModelContextTokenPressure,
} from "../../config/sessions/session-history-read.types.js";
import { isRetiredCompactionReplay } from "../../config/sessions/session-model-context-entry.js";
import { sameSessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.js";
import {
  resolveSessionTranscriptReadFence,
  withSessionContextAdmission,
} from "../../config/sessions/session-transcript-read-fence.js";
import { startSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import {
  cloneTranscriptView,
  freezeTranscriptEvents,
} from "../../config/sessions/transcript-snapshot.js";
import { sameSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import {
  withOwnedSessionTranscriptWriterFence,
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptReader,
} from "../../config/sessions/transcript-write-context.js";
import { CURRENT_SESSION_VERSION } from "../../config/sessions/version.js";
import {
  readSqliteDatabaseScopedWriteTokenForPath as readScopedWriteToken,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { registerTurnObject } from "../../infra/turn-object-census.js";
import type { Message } from "../../llm/types.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { SessionForkContextLimitError } from "../session-fork-result.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../usage.js";
import type { BashExecutionMessage, CustomMessage } from "./messages.js";
import {
  measureSessionForkTokenPressure,
  prepareSessionForkContext,
} from "./session-fork-context.js";
import { SessionManagerBranching } from "./session-manager-branching.js";
import { buildInitialContext, projectSessionModelContextEntries } from "./session-manager-codec.js";
import {
  sessionManagerOpenTranscriptCohort,
  sessionManagerReleaseTranscript,
} from "./session-manager-core.js";
import {
  sessionManagerInheritedMessages,
  sessionManagerReadInitialContext,
  sessionManagerReadTranscriptStart,
} from "./session-manager-current-turn.js";
import { prepareSessionManagerSync } from "./session-manager-incognito-scope.js";
import {
  prepareSessionManagerHydration,
  readSessionManagerContextAsync,
  readSessionManagerModelContextAsync,
} from "./session-manager-incognito.js";
import { receiveSessionManagerCommit } from "./session-manager-persistence-error.js";
import * as reload from "./session-manager-reload.js";
import type {
  SessionLeafControl,
  AppendPersistenceOptions,
  FileEntry,
  SessionEntry,
} from "./session-manager-types.js";
import type {
  SessionManagerBoundedContext,
  SessionManagerBoundedContextLimits,
  SessionManagerPersistenceTarget,
  SessionManagerTranscriptCohort,
} from "./session-manager-view-types.js";
import {
  sessionManagerReadTranscriptBranch,
  sessionManagerSealModelContext,
} from "./session-manager-view-types.js";
import {
  appendSessionTranscriptNote,
  withSessionManagerWrite,
} from "./session-manager-write-admission.js";
import {
  runSessionPersistenceAsync,
  runSessionPersistenceSync,
  sessionPersistenceStep,
  type SessionPersistenceStep,
} from "./session-persistence-operation.js";

export { CURRENT_SESSION_VERSION };

export {
  buildSessionContext,
  getLatestCompactionEntry,
  migrateSessionEntries,
} from "./session-manager-codec.js";
export { parseSessionEntries } from "./session-manager-jsonl.js";
export type {
  BranchSummaryEntry,
  CompactionEntry,
  FileEntry,
  SessionEntry,
  SessionHeader,
  SessionLeafControl,
  SessionMessageEntry,
} from "./session-manager-types.js";

export function findInheritedBranchEnd(
  manager: SessionManager,
  branch: SessionEntry[],
  through = manager.getHeader()?.inheritedThrough,
): number {
  if (!through?.length) {
    return -1;
  }
  const copied = new Set(
    through.flatMap((id) =>
      manager[sessionManagerReadTranscriptBranch](id).map((entry) => entry.id),
    ),
  );
  const end = branch.findLastIndex((entry) => copied.has(entry.id));
  return end >= 0 &&
    branch.slice(end + 1).some((e) => e.type === "compaction" || e.type === "reset")
    ? -1
    : end;
}

function loadedModelWindow(
  branch: readonly SessionEntry[],
  context: SessionTranscriptBoundedActiveContext,
  maxEvents: number,
): boolean {
  const loaded = context.events.length - (findSessionTranscriptHeader(context.events) ? 1 : 0);
  if (branch.length !== loaded) {
    return false;
  }
  const boundary = branch.findLast(
    (entry) => entry.type === "compaction" || entry.type === "reset",
  );
  const kept = boundary && context.firstKeptRanges.get(boundary.id);
  const event = (index: number) => asOptionalRecord(context.events.at(index));
  const first = String(kept && event(kept.startIndex)?.id);
  const named = kept && event(kept.endIndex)?.firstKeptEntryId;
  const skipped = context.skippedPromptCheckpoints?.length ?? 0;
  const complete =
    boundary?.type === "compaction"
      ? !context.omittedAfterBoundary &&
        kept !== undefined &&
        !kept.truncated &&
        branch.every((entry, index) => entry.id === event(index - branch.length)?.id) &&
        (first === named || context.parents.get(first) === named)
      : boundary
        ? context.completeActivePath === true && loaded + skipped === context.totalEvents
        : !context.truncated;
  const replies = branch.flatMap((entry) =>
    entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
  );
  return (
    complete &&
    (!context.truncated ||
      replies.some((reply) => !isTranscriptArtifactProvider(reply.provider))) &&
    !replies.some((reply) => isRetiredCompactionReplay(reply.providerReplay)) &&
    Array.from(iterateSessionContextEntries(branch)).length <= maxEvents
  );
}

export class SessionManager extends SessionManagerBranching {
  private preparedInitialContext?: { branch: SessionEntry[]; writeToken: string; view: object };
  [sessionManagerInheritedMessages]?: () => WeakSet<AgentMessage> | undefined;

  private constructor(
    cwd: string,
    persistenceTarget?: SessionManagerPersistenceTarget,
    loadedEntries?: readonly unknown[],
    boundedContext?: SessionManagerBoundedContext,
    version?: SessionTranscriptContextVersion,
  ) {
    super(cwd, persistenceTarget, loadedEntries, boundedContext, version);
    this.retainTranscriptWriter();
  }

  override [sessionManagerReleaseTranscript](): void {
    this.preparedInitialContext = undefined;
    this[sessionManagerInheritedMessages] = undefined;
    super[sessionManagerReleaseTranscript]();
  }

  [sessionManagerReadTranscriptStart]() {
    this.assertTranscriptWriteActive();
    const target = this.persistenceTarget;
    const version = this.transcriptVersion;
    return target && version
      ? {
          agentId: target.agentId,
          sessionId: target.sessionId,
          sessionKey: target.sessionKey,
          storePath: target.storePath,
          generation: version.generation,
          maxSeq: version.rawSeq,
        }
      : null;
  }

  async [sessionManagerReadInitialContext](options?: { historyGuard?: boolean }) {
    const restore = (branch: SessionEntry[]) => {
      const through = this.getHeader()?.inheritedThrough;
      this[sessionManagerInheritedMessages] = through?.length
        ? () => {
            const end = findInheritedBranchEnd(this, branch, through);
            return end < 0
              ? undefined
              : new WeakSet(
                  branch
                    .slice(0, end + 1)
                    .flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
                );
          }
        : undefined;
      return buildCoreSessionContext(branch);
    };
    if (
      options?.historyGuard &&
      this.boundedContextLimits &&
      !("compaction" in this.boundedContextLimits)
    ) {
      if (this.getHistoryGuardPressure(this.boundedContextLimits).shouldCompact) {
        await this.loadCompactionHistory();
        this.preparedInitialContext = undefined;
        return restore(this[sessionManagerReadTranscriptBranch]());
      }
    }
    const prepared = this.preparedInitialContext;
    this.preparedInitialContext = undefined;
    if (
      !this.persistenceTarget ||
      !this.boundedContextLimits ||
      "compaction" in this.boundedContextLimits ||
      this.pendingDeliberateAppend
    ) {
      return buildInitialContext(
        this[sessionManagerReadTranscriptBranch](),
        undefined,
        restore,
        this.pendingWritableTranscriptEntries,
      );
    }
    const initial = this.captureTranscriptView();
    const target = this.persistenceTarget;
    const cwd = this.cwd;
    const reader = prepared && getOwnedSessionTranscriptReader(target);
    if (
      prepared &&
      reader &&
      !resolveSessionTranscriptReadFence(target) &&
      prepared.writeToken ===
        readScopedWriteToken(reader.database.path, [sqliteSessionIdWriteScope(target.sessionId)]) &&
      Object.keys(prepared.view).every(
        (key) => Reflect.get(prepared.view, key) === Reflect.get(initial, key),
      )
    ) {
      this.assertTranscriptWriteActive();
      reader.assertCurrent();
      return restore(prepared.branch);
    }
    const context = await readSessionManagerModelContextAsync(
      target,
      { limits: this.boundedContextLimits },
      (snapshot) => SessionManager.fromSelectedEntries(snapshot.events, cwd, snapshot.version),
      this,
    );
    const current = this.captureTranscriptView();
    if (
      Object.keys(initial).some((key) => Reflect.get(initial, key) !== Reflect.get(current, key))
    ) {
      throw new Error("Session manager changed during initial context read");
    }
    return buildInitialContext(context[sessionManagerReadTranscriptBranch](), this.byId, restore);
  }

  flushPendingPersistence(): void {}

  /** @deprecated Await appendMessageAsync. Removal is pending until published plugins have migrated. */
  override appendMessage(
    message: Message | CustomMessage | BashExecutionMessage,
    options?: AppendPersistenceOptions,
  ): string {
    return super.appendMessage(message, options);
  }

  /** @deprecated Await appendMessageWithTranscriptAnchorAsync. Removal is pending until published plugins have migrated. */
  override appendMessageWithTranscriptAnchor(
    message: Message | CustomMessage | BashExecutionMessage,
    options?: AppendPersistenceOptions,
  ) {
    return super.appendMessageWithTranscriptAnchor(message, options);
  }

  // Active-path entries the bounded view omits between/after retained
  // entries. Preparation merges them into the prepared view so suffix replay
  // republishes them; the prefix before the first retained entry stays
  // unhydrated. Undefined when the view has no such gaps.
  private rewriteRangeStartId(firstChangedEntryId?: string): string | undefined {
    if (!firstChangedEntryId) {
      return undefined;
    }
    const realParentId = this.boundedParentIds.has(firstChangedEntryId)
      ? this.boundedParentIds.get(firstChangedEntryId)
      : this.byId.get(firstChangedEntryId)?.parentId;
    if (!realParentId || this.byId.has(realParentId)) {
      return firstChangedEntryId;
    }
    // Start at the logical parent so the stored selected path (not a side
    // append parent) decides which omitted entries belong to the branch.
    return (
      this.logicalParentsById.get(firstChangedEntryId) ??
      this.opaqueParentsById.get(realParentId) ??
      firstChangedEntryId
    );
  }

  private branchFromEntry(firstChangedEntryId?: string): SessionEntry[] {
    const branch = this[sessionManagerReadTranscriptBranch]();
    if (!firstChangedEntryId) {
      return branch;
    }
    const index = branch.findIndex((entry) => entry.id === firstChangedEntryId);
    return index < 0 ? branch : branch.slice(index);
  }

  private omittedBoundedSuffixEntries(
    completeBranch: SessionEntry[],
    firstChangedEntryId?: string,
  ): { entries: SessionEntry[]; suffixOrder: string[] } | undefined {
    const branch = this.branchFromEntry(firstChangedEntryId);
    if (!this.hasOmittedBoundedSuffixEntries(firstChangedEntryId)) {
      return undefined;
    }
    const rangeStartId = this.rewriteRangeStartId(firstChangedEntryId) ?? branch[0]?.id;
    const rangeStartIndex = rangeStartId
      ? completeBranch.findIndex((entry) => entry.id === rangeStartId)
      : 0;
    if (rangeStartIndex < 0) {
      throw new Error("Session transcript changed before rewrite preparation");
    }
    const suffix = completeBranch.slice(rangeStartIndex);
    let retainedIndex = 0;
    for (const entry of suffix) {
      if (entry.id === branch[retainedIndex]?.id) {
        retainedIndex += 1;
      }
    }
    if (retainedIndex !== branch.length) {
      throw new Error("Session transcript changed before rewrite preparation");
    }
    return {
      entries: cloneTranscriptView(suffix.filter((entry) => !this.byId.has(entry.id))),
      suffixOrder: suffix.map((entry) => entry.id),
    };
  }

  private hasOmittedBoundedSuffixEntries(firstChangedEntryId?: string): boolean {
    const branch = this.branchFromEntry(firstChangedEntryId);
    const fullBranch = this[sessionManagerReadTranscriptBranch]();
    return (
      branch.some((entry) => {
        // Unmapped (replayed/appended) entries carry their real parentId.
        const realParentId = this.boundedParentIds.has(entry.id)
          ? this.boundedParentIds.get(entry.id)
          : this.byId.get(entry.id)?.parentId;
        const index = fullBranch.findIndex((candidate) => candidate.id === entry.id);
        return realParentId !== fullBranch[index - 1]?.id;
      }) ||
      // An omitted append parent counts only when the bounded load recorded
      // it as the selected tail; a rewound append parent is unselected.
      (this.appendParentId !== null &&
        !this.byId.has(this.appendParentId) &&
        this.opaqueParentsById.has(this.appendParentId))
    );
  }

  private selectedBranchFromEvents(
    events: unknown[],
    version?: SessionTranscriptContextVersion,
    firstChangedEntryId?: string,
  ): SessionEntry[] {
    const header = this.getHeader();
    const hasHeader = events.some(
      (event) =>
        typeof event === "object" && event !== null && "type" in event && event.type === "session",
    );
    const complete = SessionManager.fromSelectedEntries(
      hasHeader || !header ? events : [header, ...events],
      this.cwd,
      version,
    );
    // Pick the candidate branch whose retained entries match this manager's
    // branch. Prefer the append parent only when the bounded load recorded
    // it as the selected (omitted) tail; after a rewind the append parent
    // can be an unselected continuation, so the selected leaf wins there.
    const retainedIds = this.branchFromEntry(firstChangedEntryId).map((entry) => entry.id);
    const appendParentIsSelectedTail =
      this.appendParentId !== null &&
      (this.appendParentId === this.leafId || this.opaqueParentsById.has(this.appendParentId));
    const candidateIds = appendParentIsSelectedTail
      ? [this.appendParentId, this.leafId]
      : [this.leafId, this.appendParentId];
    const candidates = candidateIds
      .filter((id, index, ids): id is string => Boolean(id) && ids.indexOf(id) === index)
      .filter((id) => complete.byId.has(id))
      .map((id) => complete.getBranch(id));
    const matches = (branch: SessionEntry[]) => {
      const retained = new Set(retainedIds);
      const subsequence = branch.filter((entry) => retained.has(entry.id)).map((entry) => entry.id);
      return (
        subsequence.length === retainedIds.length &&
        subsequence.every((id, index) => id === retainedIds[index])
      );
    };
    return (
      candidates.find(matches) ?? candidates[0] ?? complete[sessionManagerReadTranscriptBranch]()
    );
  }

  private suffixReadLimits(startSeq: number) {
    const rawSeq = this.transcriptVersion?.rawSeq;
    return {
      // The storage range is already selected; bound only by its row count.
      maxBytes: Number.MAX_SAFE_INTEGER,
      maxEvents: Math.max(1, (rawSeq ?? startSeq) - startSeq + 1),
      retainedCustomDataIds: [] as string[],
    };
  }

  private async readOmittedBoundedSuffixEntriesAsync(firstChangedEntryId?: string) {
    const target = this.persistenceTarget;
    if (
      !target ||
      !this.boundedContextIncomplete ||
      !this.hasOmittedBoundedSuffixEntries(firstChangedEntryId)
    ) {
      return undefined;
    }
    const hydration = prepareSessionManagerHydration(target, { manager: this });
    const assertOwned = captureOwnedTranscriptWriteAssertion(hydration.target);
    assertOwned();
    // Start the stored read at the first changed entry (or its omitted
    // parent), not at the bounded view's first retained entry.
    const rangeStartId = this.rewriteRangeStartId(firstChangedEntryId);
    const rangeSeq = rangeStartId
      ? (await hydration.readMaintenance({ operation: "identity", eventId: rangeStartId })).seq
      : undefined;
    const startSeq = rangeSeq ?? this.persistedSuffixStartSeq;
    if (startSeq !== undefined) {
      const assertVersion = async () => {
        const facts = await hydration.readMaintenance({ operation: "version" });
        if (!sameSessionTranscriptContextVersion(facts.version, this.transcriptVersion)) {
          throw new Error("Session transcript changed before rewrite preparation");
        }
      };
      await assertVersion();
      const facts = await hydration.readMaintenance({
        operation: "suffix",
        startSeq,
        ...this.suffixReadLimits(startSeq),
      });
      assertOwned();
      hydration.assertCurrent();
      await assertVersion();
      if (facts.events) {
        return this.omittedBoundedSuffixEntries(
          this.selectedBranchFromEvents(facts.events, this.transcriptVersion, firstChangedEntryId),
          firstChangedEntryId,
        );
      }
    }
    const prepared = await hydration.read();
    assertOwned();
    hydration.assertCurrent();
    if (
      prepared.kind !== "full" ||
      !sameSessionTranscriptContextVersion(prepared.snapshot.version, this.transcriptVersion)
    ) {
      throw new Error("Session transcript changed before rewrite preparation");
    }
    return this.omittedBoundedSuffixEntries(
      this.selectedBranchFromEvents(
        prepared.snapshot.events,
        prepared.snapshot.version,
        firstChangedEntryId,
      ),
      firstChangedEntryId,
    );
  }

  private readOmittedBoundedSuffixEntriesSync(firstChangedEntryId?: string) {
    const target = this.persistenceTarget;
    if (
      !target ||
      !this.boundedContextIncomplete ||
      !this.hasOmittedBoundedSuffixEntries(firstChangedEntryId)
    ) {
      return undefined;
    }
    const startSeq = this.persistedSuffixStartSeq;
    if (startSeq !== undefined) {
      const events = loadTranscriptSuffixEventsBoundedSync(
        target,
        startSeq,
        this.suffixReadLimits(startSeq),
      );
      return this.omittedBoundedSuffixEntries(
        this.selectedBranchFromEvents(events, this.transcriptVersion, firstChangedEntryId),
        firstChangedEntryId,
      );
    }
    const snapshot = SessionManager.prepareSyncRead(target).read();
    if (!sameSessionTranscriptContextVersion(snapshot.version, this.transcriptVersion)) {
      throw new Error("Session transcript changed before rewrite preparation");
    }
    return this.omittedBoundedSuffixEntries(
      this.selectedBranchFromEvents(snapshot.events, snapshot.version, firstChangedEntryId),
      firstChangedEntryId,
    );
  }

  /** @deprecated Await prepareTranscriptRewriteAsync and its commit. Removal is pending until published plugins have migrated. */
  prepareTranscriptRewrite(options?: { firstChangedEntryId?: string }) {
    prepareSessionManagerSync("prepareTranscriptRewrite", this.persistenceTarget, this);
    this.assertTranscriptWriteActive();
    const omitted = this.readOmittedBoundedSuffixEntriesSync(options?.firstChangedEntryId);
    const publish = this.persistenceTarget
      ? prepareTranscriptRewriteSync(
          this.persistenceTarget,
          () => this.assertTranscriptWriteActive(),
          this.transcriptVersion,
        )
      : undefined;
    const rewrite = this.prepareTranscriptRewriteView(publish, undefined, undefined, omitted);
    return {
      sessionManager: rewrite.sessionManager,
      commit: (ids: ReadonlyMap<string, string>) => {
        runSessionPersistenceSync(rewrite.commit(ids));
        if (omitted?.entries.length) {
          // Adopt a bounded projection of the committed branch; replay-only
          // entries must not expand the published model view. The commit is
          // already durable, so a projection rebuild in flight must not
          // turn settlement into a failure; the next reload re-bounds.
          try {
            this.reloadPersistedTranscriptSync();
          } catch {
            this.boundedContextIncomplete = true;
          }
        }
      },
    };
  }

  async prepareTranscriptRewriteAsync(options?: { firstChangedEntryId?: string }) {
    return withSessionManagerWrite(this, async (writeAdmission) => {
      this.assertTranscriptWriteActive();
      const assertNavigation = this.captureTranscriptNavigationAssertion();
      const omitted = await this.readOmittedBoundedSuffixEntriesAsync(options?.firstChangedEntryId);
      assertNavigation();
      const target = this.persistenceTarget;
      if (!target) {
        const { pendingWritableTranscriptEntries: _preparedOwnership, ...detachedView } =
          this.cloneTranscriptView();
        const assertPrepared = () => {
          assertNavigation();
          const { pendingWritableTranscriptEntries: _currentOwnership, ...currentView } =
            this.captureTranscriptView();
          if (this.persistenceTarget || !isDeepStrictEqual(currentView, detachedView)) {
            throw new Error("Session transcript changed before rewrite publication");
          }
        };
        const rewrite = this.prepareTranscriptRewriteView(undefined, undefined, assertPrepared);
        return {
          sessionManager: rewrite.sessionManager,
          commit: async (ids: ReadonlyMap<string, string>) => {
            assertPrepared();
            return withSessionManagerWrite(this, () => {
              assertPrepared();
              return runSessionPersistenceAsync(rewrite.commit(ids));
            });
          },
        };
      }
      const identity = { ...target };
      const loadedVersion = this.transcriptVersion;
      const appendParentId = this.appendParentId;
      const assertOwned = captureOwnedTranscriptWriteAssertion(identity);
      const assertCurrent = () => {
        writeAdmission?.assertCurrent();
        this.assertTranscriptWriteActive();
        assertOwned();
        assertNavigation();
        if (
          !sameSessionTranscriptTargetBinding(identity, this.persistenceTarget) ||
          this.transcriptVersion !== loadedVersion
        ) {
          throw new Error("Session transcript changed before rewrite publication");
        }
      };
      if (!loadedVersion) {
        throw new Error("Session transcript changed before rewrite publication");
      }
      const rewrite = this.prepareTranscriptRewriteView(
        undefined,
        async (entries, sources, adopt) => {
          await withSessionManagerWrite(this, async (admission) => {
            assertCurrent();
            if (!admission) {
              throw new Error("Transcript rewrite lost its persistent owner");
            }
            const assertCommitCurrent = () => {
              admission.assertCurrent();
              assertCurrent();
            };
            for (const entry of entries) {
              if (entry.type === "message") {
                entry.message = sanitizeTranscriptMessageForStorage(entry.message);
              }
            }
            const { withSessionMetadataWorker } =
              await import("./session-manager-metadata-runtime.js");
            assertCommitCurrent();
            const { env: _env, ...scope } = withOwnedSessionTranscriptWriterFence(target);
            const receipt = await receiveSessionManagerCommit("session.transcript.rewrite", () =>
              withSessionMetadataWorker(
                admission.options,
                admission.database,
                assertCommitCurrent,
                (worker) =>
                  worker.execute({
                    type: "session.transcript.rewrite",
                    input: {
                      scope: { ...scope, storePath: admission.database.path },
                      appendParentId,
                      version: loadedVersion,
                      entries,
                      sources: [...sources],
                    },
                  }),
              ),
            );
            const committed = receipt.value;
            if (committed.projectionNeedsReconcile && !receipt.failure) {
              startSessionTranscriptIndexReconcile({
                ...admission.options,
                preferredSessionId: identity.sessionId,
              });
            }
            try {
              if (receipt.failure) {
                throw receipt.failure;
              }
              assertCommitCurrent();
              for (const [index, entry] of committed.entries.entries()) {
                Object.assign(entries[index]!, entry);
              }
              adopt(committed.version);
            } catch (cause) {
              const error = new Error(
                "Session transcript rewrite committed but view publication failed",
                { cause },
              );
              this.invalidateTranscriptView(error);
              throw error;
            }
          });
        },
        undefined,
        omitted,
      );
      return {
        sessionManager: rewrite.sessionManager,
        commit: async (ids: ReadonlyMap<string, string>) => {
          await withSessionManagerWrite(this, () =>
            runSessionPersistenceAsync(rewrite.commit(ids)),
          );
          if (omitted?.entries.length) {
            try {
              await this.reloadPersistedTranscriptAsync();
            } catch {
              this.boundedContextIncomplete = true;
            }
          }
        },
      };
    });
  }

  private prepareTranscriptRewriteView(
    publish?: (
      entries: Array<SessionEntry | SessionLeafControl>,
      sources: ReadonlyMap<string, SessionEntry>,
      adopt: (version: SessionTranscriptContextVersion) => void,
    ) => void,
    publishAsync?: (...args: Parameters<NonNullable<typeof publish>>) => Promise<void>,
    assertBeforeCommit?: () => void,
    omitted?: { entries: SessionEntry[]; suffixOrder: string[] },
  ) {
    const prepared = SessionManager.inMemory(this.cwd);
    Object.assign(prepared, this.cloneTranscriptView());
    const omittedById = new Map((omitted?.entries ?? []).map((entry) => [entry.id, entry]));
    if (omitted && omitted.entries.length > 0) {
      // Merge omitted entries into the prepared view only, in branch order.
      const suffixIndex = new Map(omitted.suffixOrder.map((id, index) => [id, index]));
      let pendingIndex = 0;
      const merged: typeof prepared.fileEntries = [];
      for (const entry of prepared.fileEntries) {
        const entryIndex = suffixIndex.get(entry.id);
        while (
          pendingIndex < omitted.entries.length &&
          entryIndex !== undefined &&
          (suffixIndex.get(omitted.entries[pendingIndex]!.id) ?? Infinity) < entryIndex
        ) {
          merged.push(omitted.entries[pendingIndex]!);
          pendingIndex += 1;
        }
        merged.push(entry);
      }
      merged.push(...omitted.entries.slice(pendingIndex));
      prepared.fileEntries = merged;
      for (const entry of omitted.entries) {
        prepared.byId.set(entry.id, entry);
        prepared.boundedParentIds.set(entry.id, entry.parentId);
        prepared.opaqueParentsById.delete(entry.id);
        prepared.logicalParentsById.delete(entry.id);
        if (entry.type === "label") {
          if (entry.label) {
            prepared.labelsById.set(entry.targetId, entry.label);
            prepared.labelTimestampsById.set(entry.targetId, entry.timestamp);
          } else {
            prepared.labelsById.delete(entry.targetId);
            prepared.labelTimestampsById.delete(entry.targetId);
          }
        }
      }
      // Resolve retained entries through their now-loaded omitted parents.
      for (const [id, parentId] of prepared.boundedParentIds) {
        if (parentId && omittedById.has(parentId)) {
          prepared.logicalParentsById.delete(id);
        }
      }
      if (prepared.appendParentId && omittedById.has(prepared.appendParentId)) {
        prepared.leafId = prepared.appendParentId;
      }
    }
    const initialEntryCount = prepared.fileEntries.length;
    const persistedBoundaryCount = prepared.persistedBoundaryCount;
    prepared.persistedBoundaryCount = undefined;
    // Staging appends must materialize context-ineligible entries too; the
    // published view restores the bounded flag below.
    const boundedContextIncomplete = prepared.boundedContextIncomplete;
    prepared.boundedContextIncomplete = false;
    const loadedBoundaryCount = prepared.getBoundaryCount();
    return {
      sessionManager: prepared,
      commit: function* (
        this: SessionManager,
        rewrittenEntryIds: ReadonlyMap<string, string>,
      ): Generator<SessionPersistenceStep, void, void> {
        const publication = SessionManager.inMemory(prepared.cwd);
        Object.assign(publication, prepared.cloneTranscriptView());
        publication.boundedContextIncomplete = boundedContextIncomplete;
        const entries = publication.fileEntries
          .slice(initialEntryCount)
          .filter((entry) => entry.type !== "session");
        const sources = new Map<string, SessionEntry>();
        for (const [sourceId, destination] of rewrittenEntryIds) {
          const source = this.byId.get(sourceId) ?? omittedById.get(sourceId);
          if (!source) {
            throw new Error("Transcript rewrite source is not in the loaded view");
          }
          sources.set(destination, source);
          publication.cacheTtlProjectionPrefixes = publication.cacheTtlProjectionPrefixes?.map(
            (prefix) =>
              prefix.anchorIds.includes(sourceId)
                ? { ...prefix, anchorIds: [...prefix.anchorIds, destination] }
                : prefix,
          );
        }
        const first = entries[0];
        const source = first && sources.get(first.id);
        const parentId = source ? this.boundedParentIds.get(source.id) : undefined;
        if (first?.parentId === null && parentId !== undefined) {
          first.parentId = parentId;
          publication.boundedParentIds.set(first.id, first.parentId);
        }
        for (const entry of entries) {
          entry.appendMode = "side";
          publication.boundedParentIds.set(entry.id, entry.parentId);
          const original = sources.get(entry.id);
          if (entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE) {
            Object.assign(entry, { supersedesEntryId: original?.id });
          }
        }
        publication.buildIndex();
        for (const [id, parent] of this.opaqueParentsById) {
          if (!omittedById.has(id)) {
            publication.opaqueParentsById.set(id, parent);
          }
        }
        for (const [id, parent] of this.logicalParentsById) {
          const realParent = this.boundedParentIds.get(id);
          if (!omittedById.has(id) && !(realParent && omittedById.has(realParent))) {
            publication.logicalParentsById.set(id, parent);
          }
        }
        const last = entries.at(-1);
        const leaf = last
          ? yield* sessionPersistenceStep(
              () =>
                publication.appendLeafControlSync({ targetId: last.id, appendParentId: last.id }),
              () =>
                publication.appendLeafControlAsync({ targetId: last.id, appendParentId: last.id }),
            )
          : undefined;
        if (persistedBoundaryCount !== undefined) {
          publication.persistedBoundaryCount =
            persistedBoundaryCount + publication.getBoundaryCount() - loadedBoundaryCount;
        }
        const adopt = (version = publication.transcriptVersion) => {
          publication.transcriptVersion = version;
          publication.transcriptMutationAt = version?.updatedAt;
          Object.assign(this, publication.captureTranscriptView());
        };
        const events = leaf ? [...entries, leaf] : entries;
        assertBeforeCommit?.();
        yield* sessionPersistenceStep(
          () => (publish ? publish(events, sources, adopt) : adopt()),
          publishAsync ? () => publishAsync(events, sources, adopt) : undefined,
        );
      }.bind(this),
    };
  }

  static async openAsync(
    target: SessionTranscriptRuntimeTarget,
    cwdOverride?: string,
    contextLimits?: SessionManagerBoundedContextLimits,
    signal?: AbortSignal,
  ): Promise<SessionManager> {
    if (contextLimits) {
      return await SessionManager.openBoundedAsync(target, {
        ...contextLimits,
        cwd: cwdOverride,
        signal,
      });
    }
    const hydration = prepareSessionManagerHydration(target, { signal });
    const cwd = cwdOverride ?? process.cwd();
    const assertOwned = captureOwnedTranscriptWriteAssertion(hydration.target);
    assertOwned();
    const prepared = await hydration.read().catch((error: unknown) => {
      assertOwned();
      throw error;
    });
    signal?.throwIfAborted();
    assertOwned();
    hydration.assertCurrent();
    if (prepared.kind !== "full") {
      throw new Error("Expected a full transcript snapshot");
    }
    const entries = prepared.snapshot.events;
    const header = findSessionTranscriptHeader(entries);
    return new SessionManager(
      cwdOverride ?? header?.cwd ?? cwd,
      hydration.target,
      entries,
      undefined,
      prepared.snapshot.version,
    );
  }

  /** @deprecated Await openAsync. Removal is pending until published plugins have migrated. */
  static open(
    target: SessionTranscriptRuntimeTarget,
    cwdOverride?: string,
    contextLimits?: SessionManagerBoundedContextLimits,
  ): SessionManager {
    prepareSessionManagerSync("open", target);
    if (contextLimits) {
      return SessionManager.openBounded(target, {
        ...contextLimits,
        ...(cwdOverride !== undefined ? { cwd: cwdOverride } : {}),
      });
    }
    const hydration = SessionManager.prepareSyncRead(target);
    const snapshot = hydration.read();
    const entries = snapshot.events as FileEntry[];
    const header = entries.find(
      (entry) => typeof entry === "object" && entry !== null && entry.type === "session",
    );
    return new SessionManager(
      cwdOverride ?? header?.cwd ?? process.cwd(),
      hydration.target,
      entries,
      undefined,
      snapshot.version,
    );
  }

  /** @deprecated Await openBoundedAsync. Removal is pending until published plugins have migrated. */
  static openBounded(
    target: SessionTranscriptRuntimeTarget,
    options: SessionManagerBoundedContextLimits & { cwd?: string; onTruncated?: () => void },
  ): SessionManager {
    prepareSessionManagerSync("openBounded", target);
    const { cwd, onTruncated, ...limits } = options;
    const hydration = SessionManager.prepareSyncRead(target);
    const context = hydration.readBounded(limits);
    if (context.truncated) {
      onTruncated?.();
    }
    // SAFETY: The accessor returns the same persisted transcript event union consumed by open().
    const entries = context.events as FileEntry[];
    const header = entries.find(
      (entry) => typeof entry === "object" && entry !== null && entry.type === "session",
    );
    return new SessionManager(cwd ?? header?.cwd ?? process.cwd(), hydration.target, entries, {
      ...context,
      limits,
    });
  }

  static async [sessionManagerOpenTranscriptCohort](
    target: SessionTranscriptRuntimeTarget,
    options: SessionManagerBoundedContextLimits & { cwd?: string; signal?: AbortSignal },
    selection: SessionManagerTranscriptCohort["selection"],
    consume: (
      manager: SessionManager,
      ...prepared: Parameters<SessionManagerTranscriptCohort["consume"]>
    ) => void,
  ): Promise<SessionManager> {
    return reload.openSessionManagerBoundedView(
      target,
      options,
      (cwd, captured, context, limits) => {
        const manager = new SessionManager(cwd, captured, context.events, { ...context, limits });
        const branch = manager[sessionManagerReadTranscriptBranch]();
        const reader =
          !resolveSessionTranscriptReadFence(captured) &&
          "maxEvents" in limits &&
          loadedModelWindow(branch, context, limits.maxEvents) &&
          getOwnedSessionTranscriptReader(captured);
        const writeToken =
          reader &&
          readScopedWriteToken(reader.database.path, [
            sqliteSessionIdWriteScope(captured.sessionId),
          ]);
        if (writeToken && !manager.migrated) {
          const projectedBranch = projectSessionModelContextEntries(
            branch,
            manager.pendingWritableTranscriptEntries,
          );
          const { historyGuardSnapshot: _historyGuardSnapshot, ...view } =
            manager.captureTranscriptView();
          manager.preparedInitialContext = { branch: projectedBranch, writeToken, view };
        }
        return manager;
      },
      { selection, consume, captureView: (manager) => manager.captureTranscriptView() },
    );
  }

  static async openBoundedAsync(
    target: SessionTranscriptRuntimeTarget,
    options: SessionManagerBoundedContextLimits & {
      cwd?: string;
      onTruncated?: () => void;
      signal?: AbortSignal;
    },
  ): Promise<SessionManager> {
    return reload.openSessionManagerBoundedView(
      target,
      options,
      (cwd, captured, context, limits) =>
        new SessionManager(cwd, captured, context.events, { ...context, limits }),
    );
  }

  private static detachBounded(source: SessionManager) {
    const detached = SessionManager.fromSelectedEntries(
      freezeTranscriptEvents([source.getHeader(), ...source[sessionManagerReadTranscriptBranch]()]),
      source.getCwd(),
    );
    detached.cacheTtlProjectionPrefixes = source.cacheTtlProjectionPrefixes;
    return detached;
  }

  static async openDetachedBoundedAsync(
    target: SessionTranscriptRuntimeTarget,
    options: Parameters<typeof SessionManager.openBoundedAsync>[1],
  ): Promise<SessionManager> {
    return SessionManager.detachBounded(await SessionManager.openBoundedAsync(target, options));
  }

  /** @deprecated Await openDetachedBoundedAsync. Removal is pending until published plugins have migrated. */
  static openDetachedBounded(
    target: SessionTranscriptRuntimeTarget,
    options: Parameters<typeof SessionManager.openBounded>[1],
  ): SessionManager {
    prepareSessionManagerSync("openDetachedBounded", target);
    return SessionManager.detachBounded(SessionManager.openBounded(target, options));
  }

  /** @deprecated Await openModelContextAsync. Removal is pending until published plugins have migrated. */
  static openModelContext(
    target: SessionTranscriptRuntimeTarget,
    options: {
      cwd?: string;
      admission?: UserTurnTranscriptAdmissionReceipt;
      through?: TranscriptEntryAnchor;
      limits?: SessionModelContextLimits;
    } = {},
  ): SessionManager {
    prepareSessionManagerSync("openModelContext", target);
    const context = withSessionContextAdmission(target, options.admission, () =>
      readSessionTranscriptModelContext(target, options.through, options.limits),
    );
    return SessionManager.fromSelectedEntries(context.events, options.cwd, context.version);
  }

  static async openModelContextAsync(
    target: SessionTranscriptRuntimeTarget,
    options: {
      cwd?: string;
      admission?: UserTurnTranscriptAdmissionReceipt;
      signal?: AbortSignal;
      through?: TranscriptEntryAnchor;
      limits?: SessionModelContextLimits;
      forkRead?: "history" | "token-pressure" | SessionForkHistoryBudget;
      [sessionManagerSealModelContext]?: true;
    } = {},
  ): Promise<SessionManager> {
    return readSessionManagerModelContextAsync(target, options, (context) => {
      if (
        typeof options.forkRead === "object" &&
        (context.forkFacts ?? prepareSessionForkContext(context.events, options.forkRead))
          .historyFits === false
      ) {
        throw new SessionForkContextLimitError();
      }
      const manager = SessionManager.fromSelectedEntries(
        options[sessionManagerSealModelContext]
          ? freezeTranscriptEvents(context.events)
          : context.events,
        options.cwd,
        context.version,
      );
      registerTurnObject("session_manager", manager);
      manager.modelContextTokenPressure = context.forkFacts?.tokenPressure;
      return manager;
    });
  }

  private modelContextTokenPressure?: SessionModelContextTokenPressure;

  static readModelContextForkFactsAsync(
    target: SessionTranscriptRuntimeTarget,
    options: {
      signal?: AbortSignal;
      through?: TranscriptEntryAnchor;
      limits?: SessionModelContextLimits;
      forkRead: "latest-message" | "turn";
    },
  ): Promise<SessionModelContextForkFacts> {
    return readSessionManagerModelContextAsync(
      target,
      options,
      (context) => context.forkFacts ?? prepareSessionForkContext(context.events, options.forkRead),
    );
  }

  takeModelContextTokenPressure() {
    const measured = this.modelContextTokenPressure;
    this.modelContextTokenPressure = undefined;
    return measured ?? measureSessionForkTokenPressure(this[sessionManagerReadTranscriptBranch]());
  }

  private static fromSelectedEntries(
    contextEntries: unknown[],
    cwd?: string,
    version?: SessionTranscriptContextVersion,
  ): SessionManager {
    // SAFETY: The transcript owner preserves the entry union; the constructor applies the normal codec.
    const entries = contextEntries as FileEntry[];
    const header = entries.find((entry) => entry.type === "session");
    if (entries.length > 0) {
      assertCurrentSessionTranscriptHeader(header);
    }
    const manager = new SessionManager(
      cwd ?? header?.cwd ?? process.cwd(),
      undefined,
      entries,
      undefined,
      version,
    );
    manager.adoptLoadedTranscriptPath();
    return manager;
  }

  /** @deprecated Await readSessionContextAsync. Removal is pending until published plugins have migrated. */
  static readSessionContext<T>(
    target: SessionTranscriptRuntimeTarget,
    read: (messages: Iterable<AgentMessage>, header: unknown) => T,
    options: { admission?: UserTurnTranscriptAdmissionReceipt } = {},
  ): T {
    prepareSessionManagerSync("readSessionContext", target);
    return withSessionContextAdmission(target, options.admission, () =>
      readSessionTranscriptContextMessages(target, read),
    );
  }

  static async readSessionContextAsync<T>(
    target: SessionTranscriptRuntimeTarget,
    read: (messages: Iterable<AgentMessage>, header: unknown) => T | Promise<T>,
    options: { admission?: UserTurnTranscriptAdmissionReceipt; signal?: AbortSignal } = {},
  ): Promise<T> {
    return readSessionManagerContextAsync(target, read, options);
  }

  /**
   * @deprecated Await appendMessageToTranscriptAsync. Removal is pending until published plugins have migrated.
   */
  static appendMessageToTranscript(
    target: SessionTranscriptRuntimeTarget,
    message: Message | CustomMessage | BashExecutionMessage,
    options?: Pick<AppendPersistenceOptions, "config">,
  ): string {
    prepareSessionManagerSync("appendMessageToTranscript", target);
    const outcome = appendTranscriptMessageSync(target, {
      cwd: process.cwd(),
      message,
      ...(options?.config ? { config: options.config } : {}),
    });
    if (!outcome.ok) {
      throw new Error("Session transcript message was not persisted", { cause: outcome.error });
    }
    const result = outcome.value;
    if (!result) {
      throw new Error("Session transcript message was not persisted");
    }
    return result.messageId;
  }

  static async appendMessageToTranscriptAsync(
    target: SessionTranscriptRuntimeTarget,
    message: Message | CustomMessage | BashExecutionMessage,
    options?: Pick<AppendPersistenceOptions, "config">,
  ): Promise<string> {
    return (await appendSessionTranscriptNote(target, message, options)).messageId;
  }

  static inMemory(cwd: string = process.cwd()): SessionManager {
    return new SessionManager(cwd);
  }

  static fromEntries(entries: readonly unknown[], cwdOverride?: string): SessionManager {
    const fileEntries = structuredClone(entries) as FileEntry[];
    const header = fileEntries.find(
      (entry) => typeof entry === "object" && entry !== null && entry.type === "session",
    );
    return new SessionManager(cwdOverride ?? header?.cwd ?? process.cwd(), undefined, fileEntries);
  }
}

export type { ReadonlySessionManager } from "./session-manager-readonly.js";

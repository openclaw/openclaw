import { isPendingBackgroundResultMessage } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  readTranscriptMutationAtSync,
  validatePreparedAssistantAppendSync,
  type TranscriptEntryAnchor,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import {
  prepareTranscriptMessageAppend,
  prepareTranscriptMessageAppendForWorker,
} from "../../config/sessions/session-accessor.sqlite-transcript-message-append.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { sameSessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.js";
import { transcriptEventContextEligibility } from "../../config/sessions/session-transcript-projection-append.js";
import { recoverSessionTranscriptProjection } from "../../config/sessions/session-transcript-projection-recovery.js";
import { isRebuildingSessionTranscript } from "../../config/sessions/session-transcript-projection-unavailable.js";
import { resolveSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { messagesMatchForIdempotentReplay } from "../../config/sessions/transcript-message-equality.js";
import { prepareTranscriptPayloadForReuse } from "../../config/sessions/transcript-payload.js";
import { sameSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { isSessionTranscriptSideAppendEntry } from "../../config/sessions/transcript-tree.js";
import {
  getEffectiveSessionTranscriptWriterValidation,
  SessionTranscriptWriterClaimReboundError,
} from "../../config/sessions/transcript-write-context.js";
import type { Message } from "../../llm/types.js";
import { readOwnNestedToolActivity } from "../../sessions/nested-tool-activity.js";
import { readUserTurnMentionInvitation } from "../../sessions/user-turn-transcript-admission.js";
import type { PreparedModelPromptProjection } from "../../sessions/user-turn-transcript.types.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { recordModelFallbackStop } from "../model-fallback-stop.js";
import type { BashExecutionMessage, CustomMessage } from "./messages.js";
import { getSessionCompactionPersistenceAsync } from "./session-compaction-persistence.js";
import { withSessionManagerAppend } from "./session-manager-append-admission.js";
import {
  prepareCurrentTurnReplaySelection,
  resolveCurrentTurnEntryId,
  sessionManagerPrepareCurrentTurnReplay,
} from "./session-manager-current-turn.js";
import { generateSessionEntryId } from "./session-manager-id.js";
import { prepareSessionManagerSync } from "./session-manager-incognito-scope.js";
import { sessionManagerReadMessageAnchor } from "./session-manager-message-anchor.js";
import {
  canonicalizeSessionEntry,
  type PersistRecordResult,
  type PersistWorkerRecordResult,
} from "./session-manager-persistence-entry.js";
import {
  SessionEntryCommittedError,
  SessionManagerActorCommittedError,
} from "./session-manager-persistence-error.js";
import { readCommittedSessionManagerReload } from "./session-manager-reload.js";
import { SessionManagerSuffixPersistence } from "./session-manager-suffix-persistence.js";
import type {
  AppendPersistenceOptions,
  CustomEntry,
  SessionEntry,
  SessionMessageEntry,
} from "./session-manager-types.js";

export class SessionManagerAppend extends SessionManagerSuffixPersistence {
  #lastMessageAppend:
    | {
        anchor: TranscriptEntryAnchor;
        target: ReturnType<SessionManagerAppend["getSessionTarget"]>;
      }
    | undefined;

  [sessionManagerReadMessageAnchor](entryId: string | null | undefined) {
    this.assertTranscriptViewAvailable();
    const receipt = this.#lastMessageAppend;
    return receipt &&
      receipt.anchor.entryId === entryId &&
      receipt.anchor.generation === this.transcriptVersion?.generation &&
      this.byId.has(receipt.anchor.entryId) &&
      sameSessionTranscriptTargetBinding(receipt.target, this.persistenceTarget)
      ? receipt.anchor
      : undefined;
  }

  protected appendEntryAsync<T extends SessionEntry>(
    entry: T,
    options?: AppendPersistenceOptions,
    preserveParent = false,
    modelPromptProjection?: PreparedModelPromptProjection,
  ): Promise<{
    entry: T;
    anchor?: TranscriptEntryAnchor;
    lifecycleRevision?: string;
    appended: boolean;
    viewWasSuperseded?: true;
  }> {
    const canonical = canonicalizeSessionEntry(entry);
    return withSessionManagerAppend(
      this,
      async (admission) => {
        this.assertTranscriptWriteActive();
        if (canonical.type === "label" && !this.byId.has(canonical.targetId)) {
          throw new Error(`Entry ${canonical.targetId} not found`);
        }
        if (!preserveParent) {
          canonical.parentId = this.appendParentId;
        }
        const persistCompaction = getSessionCompactionPersistenceAsync(this);
        if (!admission && persistCompaction) {
          throw new Error("Compaction boundary validation failed");
        }
        if (!admission) {
          if (canonical.type === "message") {
            const result = this.appendMessageWithTranscriptAnchorSync(canonical.message, options);
            canonical.id = result.entryId;
            canonical.message = result.message;
            canonical.parentId = this.byId.get(result.entryId)?.parentId ?? canonical.parentId;
            return { kind: "done" as const, result: { ...result, entry: canonical } };
          }
          return {
            kind: "done" as const,
            result: this.appendEntry(canonical, options, preserveParent),
          };
        }
        const leading = (options?.leading ?? []).map((row) => {
          const entryRow = canonicalizeSessionEntry<CustomEntry>({
            type: "custom",
            id: generateSessionEntryId(),
            parentId: canonical.parentId,
            timestamp: canonical.timestamp,
            ...row,
          });
          canonical.parentId = entryRow.id;
          return entryRow;
        });
        const activeBranchAppend =
          !preserveParent &&
          !this.pendingDeliberateAppend &&
          this.appendMode !== "side" &&
          !isSessionTranscriptSideAppendEntry(canonical);
        const admittedUserId = this.persistenceTarget
          ? resolveSessionTranscriptReadFence(this.persistenceTarget)?.entryId
          : undefined;
        const target = this.getSessionTarget();
        if (!target) {
          throw new Error("Session writer worker requires a persistent session");
        }
        const sessionId = this.getSessionId();
        const assertNavigation = this.captureTranscriptNavigationAssertion();
        const message =
          canonical.type === "message"
            ? {
                prepared: prepareTranscriptMessageAppendForWorker({
                  message: canonical.message,
                  config: options?.config,
                }),
                cwd: this.cwd,
                validateTurn:
                  activeBranchAppend &&
                  (canonical.message.role === "assistant" ||
                    canonical.message.role === "toolResult" ||
                    readOwnNestedToolActivity(canonical.message) !== undefined),
                idempotencyLookup: options?.idempotencyLookup,
                mentionInvitation: readUserTurnMentionInvitation(options?.beforeFreshMessageCommit),
              }
            : undefined;
        if (canonical.type === "message" && message) {
          canonical.message = message.prepared.persistedMessage;
        }
        const committed = await this.persistWorkerRecord(
          canonical,
          activeBranchAppend ? "active-branch" : undefined,
          admission,
          "reload",
          message,
          options?.beforeFreshMessageCommit,
          undefined,
          !activeBranchAppend ||
            canonical.type !== "message" ||
            canonical.message.role === "user" ||
            message?.validateTurn === true,
          assertNavigation,
          leading,
          modelPromptProjection?.intent,
          options?.idleSummary,
        );
        const assertCurrent = () => {
          this.assertTranscriptWriteActive();
          if (
            this.getSessionId() !== sessionId ||
            !sameSessionTranscriptTargetBinding(target, this.getSessionTarget())
          ) {
            throw new SessionTranscriptWriterClaimReboundError();
          }
          if (!this.hasNewerPublishedTranscriptView(committed.committedVersion)) {
            assertNavigation();
          }
        };
        const failCommitted = (cause: unknown): never => {
          if (committed.result?.appended === false) {
            throw cause;
          }
          const error =
            canonical.type === "message"
              ? Object.assign(
                  new Error(
                    "Session entry committed, but its view could not be adopted; do not replay the append",
                    { cause },
                  ),
                  { name: "SessionMessageCommittedError" },
                )
              : new SessionEntryCommittedError(
                  canonical.id,
                  target,
                  committed.committedVersion,
                  cause,
                );
          recordModelFallbackStop(error);
          this.invalidateTranscriptView(error);
          throw error;
        };
        try {
          assertCurrent();
          const failure = committed.viewFailure;
          if (
            canonical.type === "message" &&
            committed.result?.appended &&
            this.boundedContextLimits &&
            isRebuildingSessionTranscript(failure, target) &&
            !this.hasNewerPublishedTranscriptView(committed.committedVersion)
          ) {
            return {
              kind: "recover" as const,
              leading,
              target,
              committed,
              admittedUserId,
              assertCurrent,
              assertAdmission: admission.assertCurrent,
              failCommitted,
              failure,
              fence: getEffectiveSessionTranscriptWriterValidation(target),
            };
          }
          const adopted = await this.adoptWorkerCommittedEntry(
            canonical,
            committed,
            admittedUserId,
            leading,
          );
          if (committed.modelPromptProjection) {
            await modelPromptProjection?.onCommitted(committed.modelPromptProjection);
          }
          return { kind: "done" as const, result: adopted };
        } catch (cause) {
          return failCommitted(cause);
        }
      },
      canonical.type === "compaction" && Boolean(getSessionCompactionPersistenceAsync(this)),
      async (outcome) => {
        if (outcome.kind === "done") {
          return outcome;
        }
        try {
          const signal = AbortSignal.timeout(3_000);
          const assertRecovery = () => {
            signal.throwIfAborted();
            outcome.assertAdmission();
            outcome.assertCurrent();
          };
          assertRecovery();
          await recoverSessionTranscriptProjection(outcome.target, signal, assertRecovery);
          assertRecovery();
          const reload = await readCommittedSessionManagerReload(
            outcome.target,
            this.boundedContextLimits,
            { signal, fence: outcome.fence },
          );
          assertRecovery();
          const committedId = outcome.committed.result?.adoptedMessageId ?? canonical.id;
          if (!this.hasNewerPublishedTranscriptView(outcome.committed.committedVersion)) {
            if (
              !sameSessionTranscriptContextVersion(
                reload.snapshot.version,
                outcome.committed.committedVersion,
              ) ||
              !reload.snapshot.events.some(
                (event) =>
                  isIndexedSessionEntry(event) &&
                  event.type === "message" &&
                  event.id === committedId,
              )
            ) {
              throw outcome.failure;
            }
            outcome.committed.reload = reload;
            outcome.committed.viewFailure = undefined;
          }
          const adopted = await this.adoptWorkerCommittedEntry(
            canonical,
            outcome.committed,
            outcome.admittedUserId,
            outcome.leading,
          );
          if (outcome.committed.modelPromptProjection) {
            await modelPromptProjection?.onCommitted(outcome.committed.modelPromptProjection);
          }
          return { kind: "done" as const, result: adopted };
        } catch (cause) {
          return outcome.failCommitted(cause);
        }
      },
    ).then((outcome) => {
      if (outcome.kind !== "done") {
        throw new Error("Committed session append recovery did not settle");
      }
      return outcome.result;
    });
  }
  protected appendEntry<T extends SessionEntry>(
    entry: T,
    options?: AppendPersistenceOptions,
    preserveParent = false,
  ): { entry: T; anchor?: TranscriptEntryAnchor; lifecycleRevision?: string; appended: boolean } {
    this.assertTranscriptViewAvailable();
    const canonicalEntry = canonicalizeSessionEntry(entry);
    const activeBranchAppend =
      !preserveParent &&
      !this.pendingDeliberateAppend &&
      this.appendMode !== "side" &&
      !isSessionTranscriptSideAppendEntry(canonicalEntry);
    const persistenceOptions = {
      ...options,
      ...(activeBranchAppend ? { appendIntent: "active-branch" as const } : {}),
    };
    const preparedTurnAppend =
      activeBranchAppend &&
      canonicalEntry.type === "message" &&
      (canonicalEntry.message.role === "assistant" ||
        canonicalEntry.message.role === "toolResult" ||
        readOwnNestedToolActivity(canonicalEntry.message) !== undefined);
    let attemptOptions: AppendPersistenceOptions & { expectedMutationAt?: number | null } =
      persistenceOptions;
    const admittedUserId = this.persistenceTarget
      ? resolveSessionTranscriptReadFence(this.persistenceTarget)?.entryId
      : undefined;
    if (preparedTurnAppend && this.persistenceTarget) {
      const validatedMutationAt = validatePreparedAssistantAppendSync(
        this.persistenceTarget,
        canonicalEntry.parentId,
        admittedUserId,
      );
      if (validatedMutationAt === undefined) {
        throw new SqliteTranscriptMutationConflictError(this.persistenceTarget.sessionId);
      }
      attemptOptions = {
        ...persistenceOptions,
        expectedMutationAt: validatedMutationAt,
      };
    }
    const preparedMessage =
      this.persistenceTarget && canonicalEntry.type === "message"
        ? prepareTranscriptMessageAppend({
            message: canonicalEntry.message,
            config: options?.config,
          })
        : undefined;
    if (
      preparedMessage &&
      canonicalEntry.type === "message" &&
      (canonicalEntry.message.role === "assistant" ||
        canonicalEntry.message.role === "toolResult") &&
      this.persistenceTarget
    ) {
      const envelope = {
        type: "message" as const,
        id: canonicalEntry.id,
        parentId: canonicalEntry.parentId,
        timestamp: canonicalEntry.timestamp,
      };
      const eventJson = `${JSON.stringify(envelope).slice(0, -1)},"message":${preparedMessage.messageJson}}`;
      const physical = withOpenClawAgentDatabaseReadOnly(
        ({ db }) =>
          prepareTranscriptPayloadForReuse(db, eventJson, {
            ...envelope,
            message: preparedMessage.persistedMessage,
          }),
        toDatabaseOptions(resolveSqliteTranscriptScope(this.persistenceTarget)),
      );
      if (physical.found) {
        preparedMessage.physicalPayload = physical.value;
      }
    }
    let persistenceResult;
    try {
      persistenceResult = this.persistRecord(canonicalEntry, attemptOptions, preparedMessage);
    } catch (error) {
      const retryableExplicitParentAppend =
        this.pendingDeliberateAppend ||
        this.appendMode === "side" ||
        isSessionTranscriptSideAppendEntry(canonicalEntry);
      if (
        (!activeBranchAppend && !retryableExplicitParentAppend) ||
        !(error instanceof SqliteTranscriptMutationConflictError)
      ) {
        throw error;
      }
      const canRetryPreparedAppend =
        retryableExplicitParentAppend ||
        canonicalEntry.type !== "message" ||
        canonicalEntry.message.role === "user" ||
        preparedTurnAppend;
      if (!canRetryPreparedAppend) {
        throw error;
      }
      let expectedMutationAt: number | null | undefined;
      if (preparedTurnAppend) {
        expectedMutationAt = this.persistenceTarget
          ? validatePreparedAssistantAppendSync(
              this.persistenceTarget,
              canonicalEntry.parentId,
              admittedUserId,
            )
          : undefined;
        if (expectedMutationAt === undefined) {
          throw error;
        }
      } else {
        expectedMutationAt = this.persistenceTarget
          ? readTranscriptMutationAtSync(this.persistenceTarget)
          : null;
      }
      const retryOptions = {
        ...persistenceOptions,
        expectedMutationAt,
      };
      persistenceResult = this.persistRecord(canonicalEntry, retryOptions, preparedMessage);
    }
    return this.adoptPersistedEntry(canonicalEntry, persistenceResult, admittedUserId, (append) => {
      if (append) {
        this.reloadPersistedTranscriptAfterAppend(
          append.expectedMutationAt,
          append.expectedEntryId,
          append.admittedUserId,
        );
      } else {
        this.reloadPersistedTranscriptSync();
      }
    });
  }

  protected async adoptWorkerCommittedEntry<T extends SessionEntry>(
    entry: T,
    committed: PersistWorkerRecordResult,
    admittedUserId?: string,
    leading: readonly SessionEntry[] = [],
  ): Promise<{
    entry: T;
    anchor?: TranscriptEntryAnchor;
    lifecycleRevision?: string;
    appended: boolean;
    viewWasSuperseded?: true;
  }> {
    if (committed.viewFailure instanceof SessionManagerActorCommittedError) {
      throw committed.viewFailure;
    }
    if (this.hasNewerPublishedTranscriptView(committed.committedVersion)) {
      return {
        entry: {
          ...entry,
          id: committed.result?.adoptedMessageId ?? entry.id,
          parentId:
            committed.result?.effectiveParentId !== undefined
              ? committed.result.effectiveParentId
              : entry.parentId,
        },
        anchor: committed.result?.anchor,
        lifecycleRevision: committed.result?.lifecycleRevision,
        appended: committed.result?.appended ?? true,
        viewWasSuperseded: true,
      };
    }
    if (committed.viewFailure) {
      throw committed.viewFailure;
    }
    const needsReload =
      (committed.result?.adoptedMessageId && !committed.result.appended) ||
      committed.result?.reloadAfterAppend ||
      (committed.result?.effectiveParentId !== undefined &&
        committed.result.effectiveParentId !== entry.parentId);
    const reload =
      committed.reload ??
      (needsReload && this.persistenceTarget
        ? await readCommittedSessionManagerReload(this.persistenceTarget, this.boundedContextLimits)
        : undefined);
    const priorVersion = this.transcriptVersion;
    this.transcriptVersion = committed.committedVersion;
    this.transcriptMutationAt = committed.committedVersion.updatedAt;
    const adoptReload = (append?: {
      expectedMutationAt: number | null;
      expectedEntryId: string;
      admittedUserId: string;
    }) => {
      if (!reload) {
        throw new Error("Committed session append did not supply its transcript reload");
      }
      this.adoptPreparedTranscriptReload(reload, append, this.persistenceTarget, priorVersion);
    };
    if (!needsReload) {
      for (const row of leading) {
        this.adoptPersistedEntry(row, undefined, admittedUserId, adoptReload);
      }
    }
    const projection = committed.modelPromptProjection;
    if (projection && !needsReload) {
      const previous = this.byId.get(projection.messageId);
      if (previous?.type === "message") {
        this.pendingWritableTranscriptEntries.delete(previous);
        const rewritten = { ...previous, message: projection.message };
        this.byId.set(previous.id, rewritten);
        this.fileEntries = this.fileEntries.map((candidate) =>
          candidate === previous ? rewritten : candidate,
        );
      }
    }
    return this.adoptPersistedEntry(entry, committed.result, admittedUserId, adoptReload);
  }

  protected adoptPersistedEntry<T extends SessionEntry>(
    canonicalEntry: T,
    persistenceResult: PersistRecordResult,
    admittedUserId: string | undefined,
    reload: (append?: {
      expectedMutationAt: number | null;
      expectedEntryId: string;
      admittedUserId: string;
    }) => void,
  ): { entry: T; anchor?: TranscriptEntryAnchor; lifecycleRevision?: string; appended: boolean } {
    if (persistenceResult?.adoptedMessageId) {
      canonicalEntry.id = persistenceResult.adoptedMessageId;
    }
    if (persistenceResult?.adoptedMessageId && !persistenceResult.appended) {
      reload();
    } else if (
      persistenceResult?.reloadAfterAppend ||
      (persistenceResult?.effectiveParentId !== undefined &&
        persistenceResult.effectiveParentId !== canonicalEntry.parentId)
    ) {
      if (admittedUserId) {
        if (this.transcriptMutationAt === undefined) {
          throw new Error("Session transcript append mutation fence was not returned");
        }
        reload({
          expectedMutationAt: this.transcriptMutationAt,
          expectedEntryId: canonicalEntry.id,
          admittedUserId,
        });
      } else {
        reload();
      }
    } else if (
      this.boundedContextIncomplete &&
      transcriptEventContextEligibility(canonicalEntry) === 0 &&
      !(
        canonicalEntry.type === "message" &&
        isPendingBackgroundResultMessage(canonicalEntry.message)
      )
    ) {
      const parentId =
        !isSessionTranscriptSideAppendEntry(canonicalEntry) &&
        canonicalEntry.parentId === this.appendParentId &&
        this.leafId !== this.appendParentId
          ? this.leafId
          : this.resolveCanonicalParentId(canonicalEntry.parentId);
      if (this.appendParentId && this.appendParentId !== this.leafId && !this.appendMode) {
        this.opaqueParentsById.delete(this.appendParentId);
      }
      this.opaqueParentsById.set(canonicalEntry.id, parentId);
      this.appendParentId = canonicalEntry.id;
      if (isSessionTranscriptSideAppendEntry(canonicalEntry)) {
        this.appendMode = "side";
      } else {
        this.leafId = parentId;
        this.appendMode = undefined;
      }
    } else {
      if (
        !isSessionTranscriptSideAppendEntry(canonicalEntry) &&
        canonicalEntry.parentId === this.appendParentId &&
        this.leafId !== this.appendParentId
      ) {
        this.logicalParentsById.set(canonicalEntry.id, this.leafId);
      }
      this.fileEntries.push(canonicalEntry);
      if (
        this.persistedBoundaryCount !== undefined &&
        (canonicalEntry.type === "compaction" || canonicalEntry.type === "reset")
      ) {
        this.persistedBoundaryCount += 1;
      }
      this.byId.set(canonicalEntry.id, canonicalEntry);
      this.appendParentId = canonicalEntry.id;
      if (isSessionTranscriptSideAppendEntry(canonicalEntry)) {
        this.appendMode = "side";
      } else {
        this.leafId = canonicalEntry.id;
        this.appendMode = undefined;
        this.cacheTtlProjectionPrefixes = this.cacheTtlProjectionPrefixes?.flatMap((prefix) => {
          if (prefix.anchorIds.length) {
            return [prefix];
          }
          if (canonicalEntry.type === "reset" || canonicalEntry.type === "branch_summary") {
            return [];
          }
          return [{ ...prefix, anchorIds: [canonicalEntry.id] }];
        });
      }
      if (canonicalEntry.type === "label") {
        if (canonicalEntry.label) {
          this.labelsById.set(canonicalEntry.targetId, canonicalEntry.label);
          this.labelTimestampsById.set(canonicalEntry.targetId, canonicalEntry.timestamp);
        } else {
          this.labelsById.delete(canonicalEntry.targetId);
          this.labelTimestampsById.delete(canonicalEntry.targetId);
        }
      }
    }
    this.pendingDeliberateAppend = false;
    if (canonicalEntry.type === "message") {
      this.#lastMessageAppend = persistenceResult?.anchor
        ? {
            anchor: Object.freeze({ ...persistenceResult.anchor }),
            target: this.getSessionTarget(),
          }
        : undefined;
    }
    return {
      entry: canonicalEntry,
      anchor: persistenceResult?.anchor,
      lifecycleRevision: persistenceResult?.lifecycleRevision,
      appended: persistenceResult?.appended ?? true,
    };
  }

  resolveCurrentTurnEntryId(
    isInterruptedTail?: (entry: SessionEntry) => boolean,
    options?: {
      /** @deprecated Await openAsync and traverse the complete view without this option. Removal is pending until published plugins have migrated. */
      includeOmittedCustomMessages?: boolean;
    },
  ): string | null {
    this.assertTranscriptViewAvailable();
    const includeOmitted = options?.includeOmittedCustomMessages === true;
    if (includeOmitted) {
      prepareSessionManagerSync(
        "resolveCurrentTurnEntryId",
        this.persistenceTarget,
        this,
        "openAsync, then resolveCurrentTurnEntryId without includeOmittedCustomMessages",
      );
    }
    return resolveCurrentTurnEntryId(
      {
        target: this.persistenceTarget,
        entries: this.byId,
        parentId: this.appendParentId,
        remainingAncestors: includeOmitted
          ? this.boundedContextLimits && "maxEvents" in this.boundedContextLimits
            ? this.boundedContextLimits.maxEvents
            : this.byId.size + this.opaqueParentsById.size
          : this.byId.size,
        isInterruptedTail:
          isInterruptedTail &&
          ((entry) => {
            this.ownTranscriptEntries([entry]);
            return isInterruptedTail(entry);
          }),
      },
      includeOmitted,
    );
  }

  [sessionManagerPrepareCurrentTurnReplay](
    isInterruptedTail: (entry: SessionEntry) => boolean,
    matchesUser: (entry: SessionEntry | undefined) => boolean,
    signal?: AbortSignal,
  ) {
    return prepareCurrentTurnReplaySelection(
      () => {
        this.assertTranscriptViewAvailable();
        return {
          target: this.persistenceTarget,
          version: this.transcriptVersion,
          entries: this.byId,
          parentId: this.appendParentId,
          remainingAncestors:
            this.boundedContextLimits && "maxEvents" in this.boundedContextLimits
              ? this.boundedContextLimits.maxEvents
              : this.byId.size + this.opaqueParentsById.size,
          isInterruptedTail,
          pendingDeliberateAppend: this.pendingDeliberateAppend,
        };
      },
      matchesUser,
      signal,
      this,
    );
  }

  /** @deprecated Await appendMessageAsync. Removal is pending until published plugins have migrated. */
  appendMessage(
    message: Message | CustomMessage | BashExecutionMessage,
    options?: AppendPersistenceOptions,
  ): string {
    prepareSessionManagerSync("appendMessage", this.persistenceTarget, this);
    return this.appendMessageWithTranscriptAnchorSync(message, options).entryId;
  }

  async appendMessageAsync(
    message: Message | CustomMessage | BashExecutionMessage,
    options?: AppendPersistenceOptions,
  ): Promise<string | undefined> {
    return (await this.appendMessageWithTranscriptAnchorAsync(message, options)).entryId;
  }

  async appendMessageWithTranscriptAnchorAsync(
    message: Message | CustomMessage | BashExecutionMessage,
    options?: AppendPersistenceOptions,
  ): Promise<
    ReturnType<SessionManagerAppend["appendMessageWithTranscriptAnchor"]> & {
      viewWasSuperseded?: true;
    }
  > {
    if (message.role === "assistant") {
      applyAssistantDeliveryDirectives(message);
    }
    const appended = await this.appendEntryAsync<SessionMessageEntry>(
      {
        type: "message",
        id: generateSessionEntryId(),
        parentId: this.appendParentId,
        timestamp: new Date().toISOString(),
        message,
      },
      options,
    );
    return {
      entryId: appended.entry.id,
      message: appended.entry.message,
      anchor: appended.anchor,
      lifecycleRevision: appended.lifecycleRevision,
      appended: appended.appended,
      ...(appended.viewWasSuperseded ? { viewWasSuperseded: true as const } : {}),
    };
  }

  /** @deprecated Await appendMessageWithTranscriptAnchorAsync. Removal is pending until published plugins have migrated. */
  appendMessageWithTranscriptAnchor(
    message: Message | CustomMessage | BashExecutionMessage,
    options?: AppendPersistenceOptions,
  ) {
    prepareSessionManagerSync("appendMessageWithTranscriptAnchor", this.persistenceTarget, this);
    return this.appendMessageWithTranscriptAnchorSync(message, options);
  }

  protected appendMessageWithTranscriptAnchorSync(
    message: SessionMessageEntry["message"],
    options?: AppendPersistenceOptions,
  ): {
    entryId: string;
    message: SessionMessageEntry["message"];
    anchor?: TranscriptEntryAnchor;
    lifecycleRevision?: string;
    appended: boolean;
  } {
    if (message.role === "assistant") {
      applyAssistantDeliveryDirectives(message);
    }
    if (
      !this.persistenceTarget &&
      options?.idempotencyLookup !== "caller-checked" &&
      message.role === "user" &&
      "idempotencyKey" in message &&
      typeof message.idempotencyKey === "string" &&
      message.idempotencyKey.length > 0
    ) {
      const currentTurnId = this.resolveCurrentTurnEntryId();
      const current = currentTurnId ? this.byId.get(currentTurnId) : undefined;
      if (
        current?.type === "message" &&
        current.message.role === "user" &&
        "idempotencyKey" in current.message &&
        current.message.idempotencyKey === message.idempotencyKey
      ) {
        if (!messagesMatchForIdempotentReplay(current.message, message)) {
          throw new Error(
            `Transcript idempotency key "${message.idempotencyKey}" conflicts with the admitted message.`,
          );
        }
        return {
          entryId: current.id,
          message: current.message,
          appended: false,
        };
      }
    }
    const timestamp = new Date().toISOString();
    for (const row of options?.leading ?? []) {
      this.appendEntry<CustomEntry>({
        type: "custom",
        id: generateSessionEntryId(),
        parentId: this.appendParentId,
        timestamp,
        ...row,
      });
    }
    const entry: SessionMessageEntry = {
      type: "message",
      id: generateSessionEntryId(),
      parentId: this.appendParentId,
      timestamp,
      message,
    };
    const {
      entry: persisted,
      anchor,
      lifecycleRevision,
      appended,
    } = this.appendEntry(entry, options);
    return {
      entryId: persisted.id,
      message: persisted.message,
      ...(anchor ? { anchor } : {}),
      lifecycleRevision,
      appended,
    };
  }
}

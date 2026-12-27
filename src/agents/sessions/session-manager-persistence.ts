import { publishCommittedSessionIdentity } from "../../config/sessions/session-accessor.sqlite-identity.js";
import {
  prepareTranscriptMessageAppendForWorker,
  type PreparedTranscriptMessageAppend,
} from "../../config/sessions/session-accessor.sqlite-transcript-message-append.js";
import type { SessionActorAppend } from "../../config/sessions/session-actor-contract.js";
import type {
  SessionMetadataOperations,
  SessionMetadataWorkerOperations,
} from "../../config/sessions/session-manager-write-contract.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import {
  captureSessionTranscriptQuestionAnswers,
  resolveSessionTranscriptReadFence,
} from "../../config/sessions/session-transcript-read-fence.js";
import { startSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import {
  captureSessionTranscriptTargetBinding,
  sameSessionTranscriptTargetBinding,
} from "../../config/sessions/transcript-target-binding.js";
import {
  matchesTranscriptWriter,
  ownedTranscriptWriteContext,
} from "../../config/sessions/transcript-write-context-store.js";
import {
  assertSessionTranscriptInitialWriter,
  captureOwnedTranscriptWriteAssertion,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWriterFence,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "../../llm/types.js";
import { getBackgroundSessionOwner } from "../../sessions/session-controller.background.js";
import { assertSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import { readUserTurnMentionInvitation } from "../../sessions/user-turn-transcript-admission.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { AgentMessage } from "../runtime/index.js";
import { getSessionCompactionPersistenceAsync } from "./session-compaction-persistence.js";
import { appendSessionManagerActor } from "./session-manager-actor-append.js";
import {
  withSessionManagerAppend,
  type SessionManagerAppendAdmission,
} from "./session-manager-append-admission.js";
import { SessionManagerNativePersistence } from "./session-manager-native-persistence.js";
import {
  adoptCommittedMessagePayload,
  canonicalizeSessionEntry,
  transcriptAppendNeedsReload,
  type PersistRecordOptions,
  type PersistRecordResult,
  type PersistWorkerRecordResult,
} from "./session-manager-persistence-entry.js";
import {
  committedTranscriptViewError,
  SessionEntryCommittedError,
  SessionManagerActorCommittedError,
  receiveSessionManagerCommit,
} from "./session-manager-persistence-error.js";
import type {
  ModelChangeEntry,
  SessionEntry,
  SessionHeader,
  SessionLeafControl,
} from "./session-manager-types.js";

type MetadataAppend = SessionMetadataOperations["session.metadata.append"]["output"];
type CommittedMetadataAppend = Extract<MetadataAppend["snapshot"], { ok: true }>["value"] & {
  result: NonNullable<Extract<MetadataAppend["snapshot"], { ok: true }>["value"]["result"]>;
};

function requireCommittedMetadataAppend(
  snapshot: MetadataAppend["snapshot"],
  entry: SessionEntry | SessionLeafControl,
): CommittedMetadataAppend {
  if (
    !snapshot.ok ||
    !snapshot.value.result ||
    (entry.type !== "message" && !snapshot.value.result.appended)
  ) {
    throw new Error(`Session transcript entry was not persisted: ${entry.id}`, {
      cause: snapshot.ok ? undefined : snapshot.error,
    });
  }
  return { ...snapshot.value, result: snapshot.value.result };
}

export class SessionManagerPersistence extends SessionManagerNativePersistence {
  protected async persistWorkerRecord(
    entry: SessionEntry | SessionLeafControl,
    appendIntent: "active-branch" | undefined,
    writeAdmission: SessionManagerAppendAdmission,
    view: "reload" | "none",
    message?: Omit<
      NonNullable<SessionMetadataWorkerOperations["session.metadata.append"]["input"]["message"]>,
      "messageJson"
    > & { prepared: PreparedTranscriptMessageAppend<AgentMessage> },
    beforeFreshMessageCommit?: () => void,
    expectedMutationAt?: number | null,
    retryMutationConflicts = true,
    assertNavigation?: () => void,
    initialModel?: ModelChangeEntry,
    modelPromptProjection?: SessionActorAppend["modelPromptProjection"],
  ): Promise<PersistWorkerRecordResult> {
    this.assertTranscriptWriteActive();
    const target = this.persistenceTarget;
    if (!target) {
      throw new Error("Session writer worker requires a persistent session");
    }
    const identity = { ...target };
    const sessionId = this.getSessionId();
    const { options } = writeAdmission;
    const database = "actor" in writeAdmission ? undefined : writeAdmission.database;
    const { env: _env, ...writeTarget } = withOwnedSessionTranscriptWriterFence(target);
    const captured: SessionMetadataWorkerOperations["session.metadata.append"]["input"]["scope"] & {
      storePath: string;
    } = {
      ...writeTarget,
      storePath: database?.path ?? resolveOpenClawAgentSqlitePath(options),
    };
    const operation = ownedTranscriptWriteContext.getStore()?.replyOperation;
    const moved = operation && getBackgroundSessionOwner(operation);
    const sharedAppend =
      (message?.validateTurn ||
        entry.type === "custom" ||
        (entry.type === "custom_message" && entry.customType === RUNTIME_CONTEXT_CUSTOM_TYPE)) &&
      appendIntent === "active-branch" &&
      moved &&
      matchesTranscriptWriter(captured, {
        sessionId: moved.operation.sessionId,
        backendRunId: moved.backendRunId,
      });
    if (sharedAppend) {
      delete captured.expectedWriterRunId;
    }
    const initialWriter = this.initialTranscriptWriter;
    const admission = resolveSessionTranscriptReadFence(captured);
    const questionAnswers = message?.validateTurn
      ? captureSessionTranscriptQuestionAnswers(
          { path: captured.storePath },
          captured.sessionId,
          admission?.entryId,
        )
      : undefined;
    const assertOwned = captureOwnedTranscriptWriteAssertion(identity);
    const assertBinding = () => {
      const current = this.persistenceTarget;
      if (
        this.getSessionId() !== sessionId ||
        !sameSessionTranscriptTargetBinding(identity, current)
      ) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
    };
    const assertCurrent = () => {
      writeAdmission.assertCurrent();
      assertBinding();
      if (sharedAppend) {
        assertSessionControllerOperation(moved.operation);
      }
      assertNavigation?.();
      if (initialWriter) {
        assertSessionTranscriptInitialWriter(initialWriter, identity);
      }
      assertOwned();
      questionAnswers?.assertCurrent();
    };
    const persistCompaction = getSessionCompactionPersistenceAsync(this);
    if (entry.type === "compaction" && persistCompaction) {
      if (this.persistenceHeaderPending) {
        throw new Error("Compaction boundary validation failed");
      }
      const committed = await withSessionTranscriptWriteAssertion(identity, assertCurrent, () =>
        persistCompaction({
          scope: identity,
          event: entry,
          ...(appendIntent ? { appendIntent } : {}),
          expectedMutationAt:
            expectedMutationAt !== undefined || appendIntent === "active-branch"
              ? expectedMutationAt
              : this.transcriptMutationAt,
          expectedVersion: this.transcriptVersion,
          ...(initialWriter && !initialWriter.committedFence ? { initializeEntry: true } : {}),
        }),
      ).catch((error: unknown) => {
        if (error instanceof SessionEntryCommittedError) {
          this.invalidateTranscriptView(error);
        }
        throw error;
      });
      try {
        assertCurrent();
        if (initialWriter?.committedFence) {
          Object.assign(target, initialWriter.committedFence);
        }
      } catch (cause) {
        const error = new SessionEntryCommittedError(
          committed.result.id,
          identity,
          committed.after,
          cause,
        );
        this.invalidateTranscriptView(error);
        throw error;
      }
      return {
        result: { appended: true, effectiveParentId: committed.result.parentId },
        committedVersion: committed.after,
      };
    }
    let wireEvent: SessionMetadataWorkerOperations["session.metadata.append"]["input"]["event"];
    if (entry.type === "message") {
      const { message: _message, ...envelope } = entry;
      wireEvent = envelope;
    } else {
      wireEvent = JSON.stringify(entry);
    }
    if (message) {
      Object.freeze(message.prepared.persistedMessage);
    }
    const wireMessage = message
      ? {
          messageJson: message.prepared.messageJson,
          cwd: message.cwd,
          validateTurn:
            sharedAppend && message.validateTurn ? ("background" as const) : message.validateTurn,
          idempotencyLookup: message.idempotencyLookup,
          mentionInvitation: message.mentionInvitation,
        }
      : undefined;
    const projectAppend = (
      committed: CommittedMetadataAppend,
      reload: MetadataAppend["reload"],
      failure: Error | undefined,
      loadedVersion: typeof this.transcriptVersion,
      requireReload = false,
      initialModelParentId?: string | null,
    ): PersistWorkerRecordResult => {
      const receipt = committed.result;
      const effectiveParentId =
        "effectiveParentId" in receipt && receipt.effectiveParentId !== undefined
          ? receipt.effectiveParentId
          : entry.parentId;
      const adoptedMessage = "messageId" in receipt && receipt.messageId !== entry.id;
      const reloadAfterAppend =
        receipt.appended &&
        (transcriptAppendNeedsReload(committed.before, loadedVersion) ||
          (initialModelParentId !== undefined && initialModelParentId !== initialModel?.parentId));
      if (
        requireReload &&
        !this.hasNewerPublishedTranscriptView(committed.after) &&
        (adoptedMessage || reloadAfterAppend || effectiveParentId !== entry.parentId) &&
        !reload
      ) {
        throw new Error("Session actor omitted the committed transcript reload");
      }
      if (entry.type === "message") {
        if (!("messageId" in receipt) || !message) {
          throw new Error(`Session transcript parent entry was not persisted: ${entry.id}`);
        }
        adoptCommittedMessagePayload(
          entry,
          { ...receipt, message: receipt.message ?? message.prepared.persistedMessage },
          message.idempotencyLookup,
        );
      }
      return {
        result: {
          appended: receipt.appended,
          ...("anchor" in receipt && receipt.anchor ? { anchor: receipt.anchor } : {}),
          lifecycleRevision: committed.lifecycleRevision,
          effectiveParentId,
          ...(adoptedMessage && "messageId" in receipt
            ? { adoptedMessageId: receipt.messageId }
            : {}),
          ...(reloadAfterAppend ? { reloadAfterAppend: true } : {}),
        },
        reload: reload?.ok ? reload.value : undefined,
        committedVersion: committed.after,
        viewFailure:
          failure ??
          (reload?.ok === false ? committedTranscriptViewError(reload.error) : undefined),
      };
    };
    if ("actor" in writeAdmission) {
      const actor = writeAdmission.actor;
      const header = this.persistenceHeaderPending ? this.fileEntries[0] : undefined;
      if (this.persistenceHeaderPending && header?.type !== "session") {
        throw new Error("Session transcript header was not persisted");
      }
      let loadedVersion = this.transcriptVersion;
      const append = (mutationAt: number | null | undefined) =>
        appendSessionManagerActor({
          actor,
          toolUsageRecorder: writeAdmission.toolUsageRecorder,
          assertCurrent,
          beforeFreshMessageCommit,
          toolResult: entry.type === "message" && entry.message.role === "toolResult",
          message: entry.type === "message" ? entry.message : null,
          preparedMessage: message?.prepared.persistedMessage,
          append: {
            kind: "metadata",
            ...(modelPromptProjection ? { modelPromptProjection } : {}),
            input: {
              scope: captured,
              event: wireEvent,
              ...(initialModel ? { initialModel } : {}),
              ...(wireMessage ? { message: wireMessage } : {}),
              options: {
                ...(appendIntent ? { appendIntent } : {}),
                ...(!this.persistenceHeaderPending && mutationAt !== undefined
                  ? { expectedMutationAt: mutationAt }
                  : {}),
              },
              ...(view === "reload"
                ? {
                    view: {
                      loadedVersion,
                      limits: this.boundedContextLimits,
                      admission,
                      questionAnswers: questionAnswers?.answers,
                    },
                  }
                : {}),
            },
            ...(this.persistenceHeaderPending || (initialWriter && !initialWriter.committedFence)
              ? {
                  initialization: {
                    scope: captured,
                    entry: { sessionId: captured.sessionId, updatedAt: Date.now() },
                    ...(initialWriter && !initialWriter.committedFence
                      ? { initialWriterRunId: initialWriter.writerRunId }
                      : {}),
                  },
                }
              : {}),
            ...(this.persistenceHeaderPending
              ? {
                  header: {
                    scope: captured,
                    event: JSON.stringify(header),
                    options: mutationAt !== undefined ? { expectedMutationAt: mutationAt } : {},
                  },
                }
              : {}),
          },
          onCommitted: (committed) => {
            if (committed.initialEntry?.fence) {
              initialWriter?.recordCommitted(committed.initialEntry.fence);
              Object.assign(target, committed.initialEntry.fence);
              Object.assign(captured, committed.initialEntry.fence);
            }
            const committedHeader = committed.header?.snapshot;
            if (committedHeader?.ok && committedHeader.value.result?.appended) {
              assertBinding();
              this.persistenceHeaderPending = false;
              loadedVersion = committedHeader.value.after;
            }
            const committedIdentity = committed.initialEntry?.identity;
            if (committedIdentity) {
              const databaseIdentity = actor.target.database;
              publishCommittedSessionIdentity(
                captured.agentId,
                databaseIdentity.kind === "file"
                  ? databaseIdentity.physicalIdentity
                  : databaseIdentity.incarnation,
                committedIdentity.previous,
                committedIdentity.current,
              );
              assertCurrent();
            }
          },
        });
      const authority = { assertCurrent, authorize: assertCurrent };
      const mayRefresh = retryMutationConflicts && expectedMutationAt === undefined;
      const followActiveBranch = mayRefresh && appendIntent === "active-branch" && !header;
      let mutationAt =
        expectedMutationAt !== undefined ? expectedMutationAt : this.transcriptMutationAt;
      if (followActiveBranch) {
        mutationAt = undefined;
      } else if (mayRefresh) {
        const current = actor.snapshot(authority);
        if (current) {
          mutationAt = current.transcript.version.updatedAt;
        }
      }
      let outcome;
      try {
        outcome = await append(mutationAt);
      } catch (error) {
        if (
          !mayRefresh ||
          followActiveBranch ||
          !(error instanceof SqliteTranscriptMutationConflictError)
        ) {
          throw error;
        }
        const current = actor.snapshot(authority) ?? (await actor.read(authority));
        outcome = await append(current.transcript.version.updatedAt);
      }
      try {
        if (outcome.committed.kind !== "metadata") {
          throw new Error("Session actor returned another append kind");
        }
        const value = outcome.committed.value;
        const snapshot = value.snapshot;
        const projected = projectAppend(
          requireCommittedMetadataAppend(snapshot, entry),
          value.reload,
          outcome.failure,
          loadedVersion,
          view === "reload",
          value.initialModelParentId,
        );
        if (value.projectionNeedsReconcile && !outcome.failure) {
          startSessionTranscriptIndexReconcile({
            ...options,
            preferredSessionId: captured.sessionId,
          });
        }
        return {
          ...projected,
          modelPromptProjection: outcome.committed.modelPromptProjection?.result,
        };
      } catch (cause) {
        const failure =
          outcome.failure ??
          new SessionManagerActorCommittedError(
            "session.metadata.append",
            { ok: true, value: outcome.committed.value },
            cause,
          );
        this.invalidateTranscriptView(failure);
        throw failure;
      }
    }
    if (!database) {
      throw new Error("Session append has no database owner");
    }
    const { withSessionMetadataWorker } = await runInDetachedAsyncContext(
      () => import("./session-manager-metadata-runtime.js"),
    );
    assertCurrent();
    return await withSessionMetadataWorker(
      options,
      database,
      assertCurrent,
      async (worker) => {
        if (this.persistenceHeaderPending || (initialWriter && !initialWriter.committedFence)) {
          const initialization = await receiveSessionManagerCommit(
            "session.metadata.initialize",
            () =>
              worker.execute({
                type: "session.metadata.initialize",
                input: {
                  scope: captured,
                  entry: { sessionId: captured.sessionId, updatedAt: Date.now() },
                  ...(initialWriter && !initialWriter.committedFence
                    ? { initialWriterRunId: initialWriter.writerRunId }
                    : {}),
                },
              }),
          );
          const committed = initialization.value;
          try {
            if (committed.fence) {
              if ("withMetadata" in database) {
                initialWriter?.recordCommitted(committed.fence);
              }
              Object.assign(target, committed.fence);
              Object.assign(captured, committed.fence);
            }
          } finally {
            if (committed.identity && "withMetadata" in database) {
              publishCommittedSessionIdentity(
                captured.agentId,
                database.identity.incarnation,
                committed.identity.previous,
                committed.identity.current,
              );
            }
          }
          if (initialization.failure) {
            this.invalidateTranscriptView(initialization.failure);
            throw initialization.failure;
          }
          if (!committed.owned) {
            if (captured.expectedWriterRunId !== undefined) {
              throw new SessionTranscriptWriterClaimReboundError();
            }
            throw new Error("Session transcript header was not persisted");
          }
          assertCurrent();
        }
        const appendEvent = async (
          event: SessionHeader | SessionEntry | SessionLeafControl,
          bytes: SessionMetadataWorkerOperations["session.metadata.append"]["input"]["event"],
          mutationAt: number | null | undefined,
          intent?: "active-branch",
        ) => {
          const receipt = await receiveSessionManagerCommit("session.metadata.append", () =>
            worker.execute({
              type: "session.metadata.append",
              input: {
                scope: captured,
                event: bytes,
                ...(initialModel && event.type !== "session" ? { initialModel } : {}),
                ...(event.type === "message" ? { message: wireMessage } : {}),
                options: {
                  ...(intent ? { appendIntent: intent } : {}),
                  ...(mutationAt !== undefined ? { expectedMutationAt: mutationAt } : {}),
                },
                ...(view === "reload" && event.type !== "session"
                  ? {
                      view: {
                        loadedVersion: this.transcriptVersion,
                        limits: this.boundedContextLimits,
                        admission,
                        questionAnswers: questionAnswers?.answers,
                      },
                    }
                  : {}),
              },
            }),
          );
          const result = receipt.value;
          if (result.projectionNeedsReconcile && !receipt.failure) {
            startSessionTranscriptIndexReconcile({
              ...options,
              preferredSessionId: captured.sessionId,
            });
          }
          return { ...result, failure: receipt.failure };
        };
        let loadedVersion = this.transcriptVersion;
        const append = async (initialMutationAt: number | null | undefined) => {
          let mutationAt = initialMutationAt;
          if (this.persistenceHeaderPending) {
            const header = this.fileEntries[0];
            if (!header || header.type !== "session") {
              throw new Error("Session transcript header was not persisted");
            }
            const headerReceipt = await appendEvent(header, JSON.stringify(header), mutationAt);
            const headerSnapshot = headerReceipt.snapshot;
            if (!headerSnapshot.ok || !headerSnapshot.value.result?.appended) {
              throw new Error("Session transcript header was not persisted", {
                cause: headerSnapshot.ok ? undefined : headerSnapshot.error,
              });
            }
            const committed = headerSnapshot.value;
            assertBinding();
            if (!this.hasNewerPublishedTranscriptView(committed.after)) {
              this.transcriptVersion = committed.after;
              this.transcriptMutationAt = committed.after.updatedAt;
            }
            this.persistenceHeaderPending = false;
            if (headerReceipt.failure) {
              this.invalidateTranscriptView(headerReceipt.failure);
              throw headerReceipt.failure;
            }
            mutationAt = this.transcriptMutationAt;
          }
          loadedVersion = this.transcriptVersion;
          const outcome = await appendEvent(entry, wireEvent, mutationAt, appendIntent);
          const snapshot = outcome.snapshot;
          return {
            committed: requireCommittedMetadataAppend(snapshot, entry),
            initialModelParentId: outcome.initialModelParentId,
            reload: outcome.reload,
            failure: outcome.failure,
          };
        };
        let outcome;
        try {
          outcome = await append(
            expectedMutationAt !== undefined ? expectedMutationAt : this.transcriptMutationAt,
          );
        } catch (error) {
          if (
            !retryMutationConflicts ||
            expectedMutationAt !== undefined ||
            !(error instanceof SqliteTranscriptMutationConflictError)
          ) {
            throw error;
          }
          const fresh = await worker.execute({
            type: "session.metadata.mutation",
            input: { scope: captured },
          });
          outcome = await append(fresh);
        }
        return projectAppend(
          outcome.committed,
          outcome.reload,
          outcome.failure,
          loadedVersion,
          false,
          outcome.initialModelParentId,
        );
      },
      { beforeFreshMessageCommit, initialWriter },
    );
  }

  public async persistAsync(
    entry: SessionEntry,
    options?: PersistRecordOptions,
  ): Promise<PersistRecordResult> {
    const canonical = { ...canonicalizeSessionEntry(entry) };
    return await withSessionManagerAppend(
      this,
      async (admission) => {
        const compactionPersistence = getSessionCompactionPersistenceAsync(this);
        if (!admission && compactionPersistence) {
          throw new Error("Compaction boundary validation failed");
        }
        if (!admission) {
          return this.persistRecord(canonical, options);
        }
        const target = this.getSessionTarget();
        if (!target) {
          throw new Error("Session writer worker requires a persistent session");
        }
        const capturedTarget = captureSessionTranscriptTargetBinding(target);
        const sessionId = this.getSessionId();
        const assertOwned = captureOwnedTranscriptWriteAssertion(capturedTarget);
        assertOwned();
        const message =
          canonical.type === "message"
            ? {
                prepared: prepareTranscriptMessageAppendForWorker({
                  message: canonical.message,
                  config: options?.config,
                }),
                cwd: this.cwd,
                validateTurn: false,
                idempotencyLookup: options?.idempotencyLookup,
                mentionInvitation: readUserTurnMentionInvitation(options?.beforeFreshMessageCommit),
              }
            : undefined;
        const committed = await this.persistWorkerRecord(
          canonical,
          options?.appendIntent,
          admission,
          "none",
          message,
          options?.beforeFreshMessageCommit,
          options?.expectedMutationAt,
          false,
        );
        try {
          if (
            this.getSessionId() !== sessionId ||
            !sameSessionTranscriptTargetBinding(capturedTarget, this.getSessionTarget())
          ) {
            throw new SessionTranscriptWriterClaimReboundError();
          }
          assertOwned();
          if (committed.viewFailure) {
            throw committed.viewFailure;
          }
          if (!this.hasNewerPublishedTranscriptView(committed.committedVersion)) {
            this.transcriptVersion = committed.committedVersion;
            this.transcriptMutationAt = committed.committedVersion.updatedAt;
          }
        } catch (cause) {
          if (committed.result?.appended === false) {
            throw cause;
          }
          const error = new SessionEntryCommittedError(
            committed.result?.adoptedMessageId ?? canonical.id,
            capturedTarget,
            committed.committedVersion,
            cause,
          );
          this.invalidateTranscriptView(error);
          throw error;
        }
        return canonical.type !== "message" &&
          !(canonical.type === "compaction" && compactionPersistence) &&
          !committed.result?.reloadAfterAppend &&
          committed.result?.effectiveParentId === canonical.parentId
          ? undefined
          : committed.result;
      },
      canonical.type === "compaction" && Boolean(getSessionCompactionPersistenceAsync(this)),
    );
  }
}

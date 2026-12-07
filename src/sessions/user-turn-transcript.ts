import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { captureRequesterOrigin } from "../agents/requester-origin.js";
import {
  bindSessionPendingInputSources,
  withSessionPendingInputPersistence,
  type TranscriptEntryAnchor,
} from "../config/sessions/session-accessor.js";
import {
  bindSessionPendingInputMentionInvitation,
  readSessionPendingInputRequesterOrigin,
  readWithdrawnSessionPendingInputId,
} from "../config/sessions/session-accessor.pending-inputs.js";
import {
  registerUserTurnInputActor,
  withSessionInputActor,
  type SessionInputActorBinding,
} from "../config/sessions/session-input-actor.js";
import {
  composeSessionSourceAssertion,
  runWithSessionSourceScope,
  prepareSessionSourceAuthority,
  type SessionSourceAssertion,
  createDynamicSessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { captureChatRetryCancellation } from "../cron/chat-retry.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { cancelSelfSnooze, isOriginalVisibleUserInput } from "./session-self-snooze.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import {
  getUserTurnTranscriptAdmissionOwner,
  registerUserTurnTranscriptAdmissionOwner,
  inheritUserTurnPromptReactionSource,
  projectUserTurnRequesterOrigin,
} from "./user-turn-transcript-admission.js";
import { persistUserTurnInput, stageUserTurnPendingInput } from "./user-turn-transcript-media.js";
import { createUserTurnProcessingCompletion } from "./user-turn-transcript-processing.js";
import {
  capturePersistedModelPromptProjection,
  createAudioApiKeyFailureCapture,
  confirmPersistedSteerTargetRunId,
  preparePersistedModelPromptProjection,
} from "./user-turn-transcript-updates.js";
import {
  applyUserTurnReplacementText,
  buildLateResolvedMediaMessage,
  resolvePersistedUserTurnMessage,
} from "./user-turn-transcript.message.js";
import {
  buildRunUserTurnIdempotencyKey,
  normalizePersistedSteerTargetRunId,
  preparePersistedUserTurnMessageForTranscriptWrite,
  restorePreparedUserTurnOperationalMetaForRuntime,
  rewritePersistedSteerTargetRunId,
} from "./user-turn-transcript.metadata.js";
import {
  admittedUserTurnResult,
  resolveCommittedUserTurnTranscript,
  resolveUserTurnTranscriptTarget,
  type CommittedUserTurnTranscript,
} from "./user-turn-transcript.persistence.js";
import type {
  CreateUserTurnTranscriptRecorderParams,
  NativeSteerInputIdentity,
  UserTurnTranscriptAdmissionReceipt,
  UserTurnOriginalInputCommit,
  UserTurnTranscriptPersistResult,
  UserTurnTranscriptRecorder,
  UserTurnTranscriptTarget,
  UserTurnTranscriptUpdateMode,
} from "./user-turn-transcript.types.js";

export type { UserTurnTranscriptRecorder } from "./user-turn-transcript.types.js";

export {
  buildLateMediaAttachedProjection,
  buildPersistedUserTurnMediaInputsFromFields,
  buildPersistedUserTurnMessage,
  mergePreparedUserTurnMessageForRuntime,
  resolvePersistedUserTurnText,
} from "./user-turn-transcript.message.js";

export {
  buildRunUserTurnIdempotencyKey,
  preparePersistedUserTurnMessageForTranscriptWrite,
  restorePreparedUserTurnOperationalMetaForRuntime,
};

export type DeferredUserTurnAdmission = {
  target?: UserTurnTranscriptTarget;
  sessionLifecyclePatch?: NonNullable<
    Parameters<UserTurnTranscriptRecorder["persistApproved"]>[0]
  >["sessionLifecyclePatch"];
  onPersisted?: (entry: NonNullable<UserTurnTranscriptPersistResult["sessionEntry"]>) => void;
};

const deferredAdmissionBinders = new WeakMap<
  UserTurnTranscriptRecorder,
  (admission: DeferredUserTurnAdmission) => void
>();

/** Internal handoff: commit deferred lifecycle/writer facts together with post-gate transcript persistence. */
export function bindDeferredUserTurnAdmission(
  recorder: UserTurnTranscriptRecorder,
  admission: DeferredUserTurnAdmission = {},
): void {
  deferredAdmissionBinders.get(recorder)?.(admission);
}

export function createUserTurnTranscriptRecorder(
  params: CreateUserTurnTranscriptRecorderParams,
): UserTurnTranscriptRecorder {
  const logicalTurnId = randomUUID();
  const cancelRetries = captureChatRetryCancellation();
  let requesterOrigin = captureRequesterOrigin({ requesterOrigin: params.input?.requesterOrigin });
  let message = resolvePersistedUserTurnMessage(params);
  let blocked = false;
  let runtimePersisted = false;
  let persistedResult: UserTurnTranscriptPersistResult | undefined;
  let committedInput: CommittedUserTurnTranscript | undefined;
  let resolvedPersistenceTarget: UserTurnTranscriptTarget | undefined;
  let admissionReceipt: UserTurnTranscriptAdmissionReceipt | undefined;
  let admittedMessage: PersistedUserTurnMessage | undefined;
  let runtimePersistencePromise: Promise<void> | undefined;
  let selfPersistencePromise: Promise<UserTurnTranscriptPersistResult | undefined> | undefined;
  let resolvedMessagePromise: Promise<PersistedUserTurnMessage | undefined> | undefined;
  let persistedMessageNotified = false;
  let originalInputCommitted = false;
  let inputAlreadyAccepted = params.inputAlreadyAccepted === true;
  let resolvedSourceMessage: PersistedUserTurnMessage | undefined;
  let runtimePersistedMessage: PersistedUserTurnMessage | undefined;
  let sentToProvider = false;
  let admissionHandler:
    | ((admission: UserTurnTranscriptAdmissionReceipt) => void | Promise<void>)
    | undefined;
  let admissionWrite: Promise<void> | undefined;
  let replacementText: string | undefined;
  let confirmedSteerTargetRunId: string | undefined;
  let pendingInput: Awaited<ReturnType<typeof stageUserTurnPendingInput>>;
  // The committed input keeps its run identity across later preparation attempts.
  let acceptedPendingInputRunId: string | undefined;
  let acceptedPendingInputId: string | undefined;
  let staging: Promise<boolean> | undefined;
  const processing = createUserTurnProcessingCompletion(
    () => pendingInput,
    params.pendingInputSources,
    (receipt) => {
      if (pendingInput === receipt) {
        pendingInput = undefined;
        staging = undefined;
      }
    },
  );

  const adoptPendingInput = (receipt: NonNullable<typeof pendingInput>) => {
    pendingInput = receipt;
    if (params.prepareMentionInvitation) {
      bindSessionPendingInputMentionInvitation(receipt, params.prepareMentionInvitation);
    }
    requesterOrigin = readSessionPendingInputRequesterOrigin(receipt);
    message = projectUserTurnRequesterOrigin(receipt.message, requesterOrigin);
    resolvedMessagePromise = Promise.resolve(message);
  };

  const applyMessageOverrides = (candidate: PersistedUserTurnMessage | undefined) => {
    const replacement = applyUserTurnReplacementText(candidate, replacementText);
    const next = rewritePersistedSteerTargetRunId(
      projectUserTurnRequesterOrigin(replacement, requesterOrigin),
      confirmedSteerTargetRunId,
    );
    // Native mirrors must reuse this admission even when no transport supplied a key.
    return next && !next.idempotencyKey
      ? { ...next, idempotencyKey: buildRunUserTurnIdempotencyKey(logicalTurnId) }
      : next;
  };

  const handlePersistenceError = (error: unknown) => {
    if (params.onPersistenceError) {
      try {
        params.onPersistenceError(error);
      } catch {
        // Diagnostics cannot change an already committed transcript outcome.
      }
      return;
    }
    void import("../globals.js")
      .then(({ logVerbose }) => {
        logVerbose(
          `failed to persist ${params.errorContext ?? "user turn transcript"}: ${String(error)}`,
        );
      })
      .catch(() => undefined);
  };

  const resolveMessageForPersistence = async (): Promise<PersistedUserTurnMessage | undefined> => {
    if (!params.message && params.resolveInput && !resolvedMessagePromise) {
      resolvedMessagePromise = (async () => {
        try {
          const resolvedInput = await params.resolveInput?.();
          if (!requesterOrigin && resolvedInput?.requesterOrigin) {
            requesterOrigin = captureRequesterOrigin({
              requesterOrigin: resolvedInput.requesterOrigin,
            });
          }
          const input = resolvedInput ?? params.input;
          const resolvedMessage =
            resolvePersistedUserTurnMessage({
              message: params.message,
              input: input ? { ...input, requesterOrigin } : undefined,
            }) ?? message;
          return applyMessageOverrides(resolvedMessage);
        } catch (error) {
          handlePersistenceError(error);
          return applyMessageOverrides(message);
        }
      })();
    }
    const resolved = await (params.message || !params.resolveInput
      ? applyMessageOverrides(message)
      : resolvedMessagePromise);
    admissionOwner.captureSubmittedText(resolved);
    resolvedSourceMessage =
      params.pendingInputSources && resolved ? structuredClone(resolved) : resolved;
    if (!pendingInput && resolved && params.pendingInputSources) {
      const sources = params.pendingInputSources.flatMap(
        (source) => getUserTurnTranscriptAdmissionOwner(source)?.pendingInput() ?? [],
      );
      if (sources.length > 0 && sources.length !== params.pendingInputSources.length) {
        throw new Error("Collected input cannot mix staged and unstaged source approval");
      }
      pendingInput = bindSessionPendingInputSources(sources, resolved);
      if (pendingInput) {
        adoptPendingInput(pendingInput);
      }
    }
    return pendingInput?.message ?? resolved;
  };

  const notifyMessagePersisted = (persistedMessage?: PersistedUserTurnMessage) => {
    const notificationMessage = persistedMessage ?? persistedResult?.message ?? message;
    if (!notificationMessage || persistedMessageNotified || !params.onMessagePersisted) {
      return;
    }
    persistedMessageNotified = true;
    try {
      void Promise.resolve(params.onMessagePersisted(notificationMessage)).catch(
        handlePersistenceError,
      );
    } catch (error) {
      handlePersistenceError(error);
    }
  };

  const notifyOriginalInputCommitted = (commit: UserTurnOriginalInputCommit) => {
    const sourceMessage = commit.message;
    const metadata = sourceMessage["__openclaw"];
    if (originalInputCommitted || blocked || !isOriginalVisibleUserInput(sourceMessage)) {
      return;
    }
    originalInputCommitted = true;
    // Promotion/replay of custody already accepted at staging isn't a new user input.
    if (!inputAlreadyAccepted && !acceptedPendingInputId && !params.pendingInputSources?.length) {
      cancelSelfSnooze(commit.anchor);
    }
    // Collection commits one framed message, but each source owns its sender and
    // selections. A rewritten aggregate no longer attests those original bytes.
    if (
      params.pendingInputSources &&
      metadata?.humanMentions?.length &&
      isDeepStrictEqual(
        sourceMessage.content,
        (pendingInput?.message ?? resolvedSourceMessage ?? message)?.content,
      )
    ) {
      for (const source of params.pendingInputSources) {
        getUserTurnTranscriptAdmissionOwner(source)?.onOriginalInputCommitted?.(commit.anchor);
      }
    }
    try {
      void Promise.resolve(params.onOriginalInputCommitted?.(commit)).catch(handlePersistenceError);
    } catch (error) {
      handlePersistenceError(error);
    }
  };

  const recordAdmission = (
    receipt: TranscriptEntryAnchor | UserTurnTranscriptAdmissionReceipt,
    persistedMessage: PersistedUserTurnMessage,
    detached = false,
    fresh = false,
  ): Promise<void> => {
    if (admissionReceipt) {
      return admissionWrite ?? Promise.resolve();
    }
    const admission: UserTurnTranscriptAdmissionReceipt =
      "logicalTurnId" in receipt ? receipt : { ...receipt, logicalTurnId, role: "user" };
    admissionReceipt = admission;
    admittedMessage = persistedMessage;
    const run = async () => {
      if (
        fresh &&
        !inputAlreadyAccepted &&
        !acceptedPendingInputId &&
        !params.pendingInputSources?.length &&
        !blocked &&
        isOriginalVisibleUserInput(persistedMessage)
      ) {
        await cancelRetries([{ agentId: admission.agentId, sessionKey: admission.sessionKey }]);
      }
      await audioKeyFailures.afterAdmission(admissionHandler?.(admission));
    };
    // Runtime writes must queue behind the transcript writer instead of reentering it.
    admissionWrite = detached ? runInDetachedAsyncContext(run) : run();
    // The turn owner awaits this write; an early rejection must not be unobserved.
    admissionWrite.catch(() => undefined);
    return admissionWrite;
  };

  const refreshAdmission = (
    admission: UserTurnTranscriptAdmissionReceipt,
    persistedMessage: PersistedUserTurnMessage,
  ) => {
    admissionReceipt = admission;
    admittedMessage = persistedMessage;
    runtimePersistedMessage = persistedMessage;
    if (persistedResult) {
      persistedResult = { ...persistedResult, admission, message: persistedMessage };
    }
  };

  const audioKeyFailures = createAudioApiKeyFailureCapture({
    admission: () => (blocked ? undefined : admissionReceipt),
    admitting: () => admissionWrite,
    onCommitted: refreshAdmission,
    onError: handlePersistenceError,
  });

  // Steering resolves its message at enqueue; the target run is stamped on the committed row.
  const stampSteer = async (runId: string, identity?: NativeSteerInputIdentity) =>
    admissionReceipt &&
    confirmPersistedSteerTargetRunId(admissionReceipt, runId, identity).then(
      (confirmed) => confirmed && refreshAdmission(confirmed.admission, confirmed.message),
      identity ? undefined : handlePersistenceError,
    );

  const waitForRuntimePersistence = async () => {
    if (runtimePersistencePromise) {
      try {
        await runtimePersistencePromise;
      } catch (error) {
        handlePersistenceError(error);
      }
    }
    // A failed durable admission reaches the turn owner before provider dispatch.
    await admissionWrite;
  };

  const prepareProjectionParams = async (text: string, assertCurrent: () => void) => {
    await waitForRuntimePersistence();
    if (!admissionReceipt && selfPersistencePromise) {
      await selfPersistencePromise;
    }
    assertCurrent();
    if (blocked || !admissionReceipt || !admittedMessage) {
      throw new Error("Model prompt projection requires a live, persisted user turn");
    }
    return {
      admission: admissionReceipt,
      message: admittedMessage,
      text,
      assertCurrent,
      externalDispatch: sentToProvider && admissionOwner.promptProjection !== "captures",
      assertWritable: () => {
        assertCurrent();
        if (blocked || sentToProvider) {
          throw new Error("Model prompt projection must be captured before provider dispatch");
        }
      },
      onCommitted: refreshAdmission,
    };
  };

  let inputActorBinding: SessionInputActorBinding | undefined;
  let deferredAdmission: DeferredUserTurnAdmission | undefined;
  let inputApproved = false;
  const persistPreparedWithoutActor = async (
    options: NonNullable<Parameters<UserTurnTranscriptRecorder["persistApproved"]>[0]> & {
      waitForRuntime: boolean;
      skipWhenBlocked: boolean;
      excludeFromContext?: true;
      message?: PersistedUserTurnMessage;
    },
  ): Promise<UserTurnTranscriptPersistResult | undefined> => {
    const storageTarget = options.storageTarget ? { ...options.storageTarget } : undefined;
    if (options.skipWhenBlocked && blocked) {
      return undefined;
    }
    if (!options.message && !message && !params.resolveInput) {
      return undefined;
    }
    if (options.waitForRuntime) {
      await waitForRuntimePersistence();
      if (deferredAdmission && !inputApproved && !recorder.hasPersisted()) {
        return undefined;
      }
    }
    if (selfPersistencePromise) {
      const existingPromise = selfPersistencePromise;
      const existingResult = await existingPromise;
      if (existingResult || !options.retryIfUnpersisted) {
        return persistedResult ?? existingResult;
      }
      // A guarded store write can lose a session-generation race without appending.
      // Explicit retry callers may re-resolve the target, but concurrent ownership stays shared.
      if (selfPersistencePromise !== existingPromise) {
        return await selfPersistencePromise;
      }
      selfPersistencePromise = undefined;
    }
    if (!options.message && persistedResult) {
      return persistedResult;
    }
    const persistencePromise = (async () => {
      if (!options.message && committedInput && resolvedPersistenceTarget) {
        const result = await resolveCommittedUserTurnTranscript(committedInput, {
          ...resolvedPersistenceTarget,
          logicalTurnId,
        });
        if (result) {
          persistedResult = result;
          await recordAdmission(result.admission, result.message, false, result.appended);
          if (result.appended) {
            notifyOriginalInputCommitted({ message: result.message, anchor: result.admission });
          }
        }
        return result;
      }
      const messageToPersist = options.message ?? (await resolveMessageForPersistence());
      if (!messageToPersist) {
        return undefined;
      }
      const resolvedMessage = options.excludeFromContext
        ? { ...messageToPersist, excludeFromContext: true as const }
        : messageToPersist;
      const activeDeferredAdmission = deferredAdmission;
      const target = await resolveUserTurnTranscriptTarget(
        options.target ?? activeDeferredAdmission?.target ?? params.target,
      );
      if (!target) {
        return undefined;
      }
      if (
        storageTarget &&
        (storageTarget.agentId !== target.agentId ||
          storageTarget.sessionKey !== target.sessionKey ||
          storageTarget.sessionId !== target.sessionId)
      ) {
        throw new Error("User turn transcript identity changed before its admitted storage write");
      }
      const resolvedTarget = {
        ...target,
        ...(storageTarget ? { storePath: storageTarget.storePath } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      };
      resolvedPersistenceTarget = resolvedTarget;
      const updateMode = options.updateMode ?? params.updateMode ?? "inline";
      const persistMessage = async (
        candidate: PersistedUserTurnMessage,
        candidateUpdateMode: UserTurnTranscriptUpdateMode,
      ) => {
        const assertOriginalInput =
          candidate.idempotencyKey === message?.idempotencyKey
            ? recorder.assertOriginalInputCommit
            : undefined;
        const persist = () =>
          persistUserTurnInput(recorder, {
            ...resolvedTarget,
            logicalTurnId,
            message: projectUserTurnRequesterOrigin(candidate, requesterOrigin),
            // Rejection records an audit message, not an admitted Goal.
            sessionTurnMutation: blocked ? undefined : params.sessionTurnMutation,
            expectedSessionId:
              options.expectedSessionId ||
              activeDeferredAdmission?.target?.sessionId ||
              resolvedTarget.expectedSessionId,
            sessionLifecyclePatch:
              options.sessionLifecyclePatch ??
              (blocked ? undefined : activeDeferredAdmission?.sessionLifecyclePatch) ??
              params.sessionLifecyclePatch,
            expectedSessionState: options.expectedSessionState ?? params.expectedSessionState,
            updateMode: candidateUpdateMode,
            beforeMessageWrite: params.beforeMessageWrite ?? resolvedTarget.beforeMessageWrite,
            beforeFreshMessageCommit: options.beforeFreshMessageCommit
              ? composeSessionSourceAssertion([
                  options.beforeFreshMessageCommit,
                  assertOriginalInput,
                ])
              : assertOriginalInput,
            onOriginalInputCommitted: notifyOriginalInputCommitted,
            prepareMentionInvitation: params.prepareMentionInvitation,
            onCommitted: (committed, acceptCompletion) => {
              committedInput = committed;
              admittedMessage = committed.message;
              const result = admittedUserTurnResult(
                committed,
                logicalTurnId,
                resolvedTarget.sessionKey,
              );
              if (result) {
                persistedResult = result;
                acceptCompletion(() =>
                  recordAdmission(result.admission, result.message, false, result.appended),
                );
              }
              notifyMessagePersisted(committed.message);
            },
          });
        // Queued input prepares current custody before its worker transaction;
        // consumed input can still mirror its committed bytes after custody closes.
        if (pendingInput?.state === "queued" && pendingInput.runAsync) {
          return await pendingInput.runAsync(persist);
        }
        return await (pendingInput
          ? withSessionPendingInputPersistence(pendingInput, persist)
          : persist());
      };
      const lateMediaMessage =
        sentToProvider || runtimePersisted || persistedResult
          ? buildLateResolvedMediaMessage({
              admittedMessage:
                admittedMessage ?? runtimePersistedMessage ?? persistedResult?.message ?? message,
              resolvedMessage,
            })
          : undefined;
      if (lateMediaMessage) {
        // Durable admission fixes the original bytes, including while projection
        // capture is preparing dispatch. New media belongs to a separate turn.
        if (!runtimePersisted && !persistedResult && message) {
          const admittedResult = await persistMessage(message, updateMode);
          if (admittedResult) {
            persistedResult = admittedResult;
            await recordAdmission(
              admittedResult.admission,
              admittedResult.message,
              false,
              admittedResult.appended,
            );
            notifyMessagePersisted(admittedResult.message);
          }
        }
        const appendedMedia = await persistMessage(lateMediaMessage, "none");
        persistedResult = appendedMedia ?? persistedResult;
        return appendedMedia;
      }
      if (runtimePersisted) {
        return undefined;
      }
      if (persistedResult) {
        return persistedResult;
      }
      const result = await persistMessage(resolvedMessage, updateMode);
      if (result) {
        persistedResult = result;
        if (result.sessionEntry && !blocked) {
          activeDeferredAdmission?.onPersisted?.(result.sessionEntry);
        }
        await recordAdmission(result.admission, result.message, false, result.appended);
        notifyMessagePersisted(result.message);
      }
      return result;
    })();
    selfPersistencePromise = persistencePromise;
    try {
      const result = await persistencePromise;
      if (!result && options.retryIfUnpersisted && selfPersistencePromise === persistencePromise) {
        selfPersistencePromise = undefined;
      }
      return result;
    } catch (error) {
      // Approved custody retries only its idempotent write under the same live
      // owner. A cached rejection must not poison a later definitive fallback.
      if ((committedInput || pendingInput) && selfPersistencePromise === persistencePromise) {
        selfPersistencePromise = undefined;
      }
      handlePersistenceError(error);
      throw error;
    }
  };
  const persistPrepared = (options: Parameters<typeof persistPreparedWithoutActor>[0]) => {
    const persist = () =>
      withSessionInputActor(inputActorBinding, () => persistPreparedWithoutActor(options));
    const guard: SessionSourceAssertion | undefined = params.sessionTurnMutation?.assertCurrent;
    if (!guard?.prepareSessionSourceScope || (!options.message && persistedResult)) {
      return persist();
    }
    // Goal admission may enter a worker-owned database runtime. Prepare sharing
    // predicates before that boundary, rather than recursively reading its writer.
    const source = Object.assign(() => guard(), {
      async prepareSessionSourceScope() {
        const prepared = await prepareSessionSourceAuthority(guard);
        return { ...prepared, scopedSources: new Map([[guard, prepared]]) };
      },
    });
    return runWithSessionSourceScope(source, persist);
  };
  const recorder: UserTurnTranscriptRecorder = {
    get message() {
      return message;
    },
    recordAudioApiKeyFailures: audioKeyFailures.record,
    // Runtime replay consumes the committed hook decision; persistence still resolves late media.
    resolveMessage: async () =>
      recorder.getPersistedMessage?.() ?? (await resolveMessageForPersistence()),
    assertOriginalInputCommit: params.assertOriginalInputCommit
      ? createDynamicSessionSourceAssertion(
          () =>
            !blocked && !persistedResult && !runtimePersisted && !pendingInput && !sentToProvider
              ? params.assertOriginalInputCommit
              : undefined,
          () => {
            throw new Error("Original input custody changed before transcript commit");
          },
        )
      : undefined,
    stageApproved: (options) =>
      withSessionInputActor(inputActorBinding, () => {
        staging ??= (async () => {
          const candidate = await resolveMessageForPersistence();
          if (pendingInput) {
            return pendingInput.state !== "consumed";
          }
          const target = await resolveUserTurnTranscriptTarget(params.target);
          if (!candidate || !target || persistedResult || runtimePersisted) {
            return false;
          }
          const stagedOrigin = requesterOrigin;
          const runId = acceptedPendingInputRunId ?? options.runId;
          const adopt = (receipt: NonNullable<typeof pendingInput>) => {
            acceptedPendingInputRunId ??= runId;
            acceptedPendingInputId ??= receipt.inputId;
            adoptPendingInput(receipt);
          };
          pendingInput = await stageUserTurnPendingInput(recorder, target, {
            ...options,
            runId,
            // A retained ID without a receipt means this recorder confirmed relinquishment.
            reattachInputId: acceptedPendingInputId,
            requestFingerprint: params.pendingInputRequestFingerprint,
            reclaimCancelledSourceTurn: params.reclaimCancelledSourceTurn,
            trackCompletion: params.trackInputCompletion,
            retryCancelled: options.retryCancelled || params.sessionTurnMutation?.kind === "goal",
            replaySourceSessionKeys: params.pendingInputReplaySourceSessionKeys,
            message: projectUserTurnRequesterOrigin(candidate, requesterOrigin),
            onCommitted: adopt,
            inputAlreadyAccepted,
            prepareMessageAfterIdempotencyCheck: (next) =>
              preparePersistedUserTurnMessageForTranscriptWrite(
                projectUserTurnRequesterOrigin(next, stagedOrigin),
                {
                  ...target,
                  beforeMessageWrite: params.beforeMessageWrite ?? target.beforeMessageWrite,
                },
              ),
          });
          if (!pendingInput) {
            return false;
          }
          adopt(pendingInput);
          return pendingInput.state !== "consumed";
        })();
        return staging;
      }),
    getPendingInputMessage: () => pendingInput?.message,
    ...processing,
    isPendingInputConsumed: () => pendingInput?.state === "consumed",
    get validateCommittedReplay() {
      return pendingInput?.validateCommittedReplay;
    },
    replaceTextBeforePersistence: (text) => {
      if (pendingInput || persistedResult || runtimePersisted || sentToProvider) {
        return;
      }
      replacementText = text;
      message = applyMessageOverrides(message);
      resolvedMessagePromise = undefined;
      admissionOwner.invalidateSubmittedText();
    },
    confirmSteerTargetRunIdForPersistence: async (targetRunId, identity) => {
      const runId = normalizePersistedSteerTargetRunId(targetRunId);
      if (!runId || (confirmedSteerTargetRunId === runId && !identity)) {
        return;
      }
      confirmedSteerTargetRunId = runId;
      message = applyMessageOverrides(message);
      resolvedMessagePromise = undefined;
      // Before the commit, the runtime commit chain stamps the row; acceptance never waits.
      // A harness that self-persists only after queueMessage resolves would miss the stamp.
      await stampSteer(runId, identity);
    },
    getPersistedMessage: () =>
      admittedMessage ?? runtimePersistedMessage ?? persistedResult?.message,
    captureModelPromptProjection: async (text, assertCurrent) =>
      capturePersistedModelPromptProjection(await prepareProjectionParams(text, assertCurrent)),
    prepareModelPromptProjection: async (text, assertCurrent) =>
      preparePersistedModelPromptProjection(await prepareProjectionParams(text, assertCurrent)),
    getAdmissionReceipt: () => admissionReceipt,
    setAdmissionHandler: (handler) => {
      admissionHandler = handler;
    },
    markSentToProvider: () => {
      if (sentToProvider) {
        return;
      }
      sentToProvider = true;
      if (!params.onInputSubmitted) {
        return;
      }
      try {
        void Promise.resolve(params.onInputSubmitted()).catch(handlePersistenceError);
      } catch (error) {
        handlePersistenceError(error);
      }
    },
    markRuntimePersistencePending: (pending) => {
      runtimePersistencePromise = pending;
    },
    markRuntimePersisted: (persistedMessage, receipt, persistence) => {
      runtimePersistedMessage = persistedMessage;
      runtimePersisted = true;
      if (persistedMessage && receipt) {
        if (persistence?.appended === true) {
          notifyOriginalInputCommitted({ message: persistedMessage, anchor: receipt });
        }
        // Settled by waitForRuntimePersistence.
        const admission = recordAdmission(
          receipt,
          persistedMessage,
          true,
          persistence?.appended === true,
        );
        const runId = confirmedSteerTargetRunId;
        if (runId) {
          // The stamp joins the admission write that the turn owner already awaits; it is a
          // no-op when the committed row already names this run.
          admissionWrite = admission.then(() => runInDetachedAsyncContext(() => stampSteer(runId)));
          admissionWrite.catch(() => undefined);
        }
      }
      if (persistedMessage && persistedResult) {
        persistedResult = {
          ...persistedResult,
          message: persistedMessage,
        };
      }
      notifyMessagePersisted(persistedMessage);
    },
    markBlocked: () => {
      blocked = true;
    },
    hasPersisted: () =>
      committedInput !== undefined || persistedResult !== undefined || runtimePersisted,
    isBlocked: () => blocked,
    // An admission write from runtime persistence must also settle before provider dispatch.
    hasRuntimePersistencePending: () =>
      runtimePersistencePromise !== undefined || admissionWrite !== undefined,
    waitForRuntimePersistence,
    persistApproved: async (options) => {
      inputApproved = true;
      return await persistPrepared({
        ...options,
        waitForRuntime: false,
        skipWhenBlocked: true,
      });
    },
    persistHandledReply: async () =>
      deferredAdmission && !recorder.hasPersisted()
        ? await persistPrepared({
            waitForRuntime: false,
            skipWhenBlocked: true,
            excludeFromContext: true,
          })
        : undefined,
    persistBlocked: async (blockedMessage, options) => {
      blocked = true;
      return await persistPrepared({
        ...options,
        waitForRuntime: false,
        skipWhenBlocked: false,
        message: blockedMessage,
      });
    },
    persistFallback: async (options) =>
      await persistPrepared({
        ...options,
        waitForRuntime: true,
        skipWhenBlocked: true,
      }),
  };

  registerUserTurnInputActor(recorder, (binding) => {
    inputActorBinding = binding;
  });
  deferredAdmissionBinders.set(recorder, (admission) => {
    deferredAdmission = admission;
  });
  const admissionOwner = registerUserTurnTranscriptAdmissionOwner(recorder, params, {
    markInputAccepted: () => {
      inputAlreadyAccepted = true;
    },
    onOriginalInputCommitted: (anchor) => {
      const sourceMessage = pendingInput?.message ?? resolvedSourceMessage ?? message;
      if (sourceMessage) {
        notifyOriginalInputCommitted({ message: sourceMessage, anchor });
      }
    },
    prepareMentionInvitation: params.prepareMentionInvitation,
    requesterOrigin: () =>
      pendingInput ? readSessionPendingInputRequesterOrigin(pendingInput) : requesterOrigin,
    pendingInput: () => pendingInput,
    withdrawnInputId: () => readWithdrawnSessionPendingInputId(pendingInput),
    receipt: () => admissionReceipt,
    message: () => admittedMessage,
    blocked: () => blocked || confirmedSteerTargetRunId !== undefined,
    sentToProvider: () => sentToProvider,
    refresh: refreshAdmission,
  });
  inheritUserTurnPromptReactionSource(recorder, params.pendingInputSources);
  return recorder;
}

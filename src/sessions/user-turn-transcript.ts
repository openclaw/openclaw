import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { captureRequesterOrigin } from "../agents/requester-origin.js";
import {
  bindSessionPendingInputSources,
  withSessionPendingInputPersistence,
  type TranscriptEntryAnchor,
} from "../config/sessions/session-accessor.js";
import {
  bindPendingChatRecovery,
  bindSessionPendingInputMentionInvitation,
  prepareCollectedInputOrigin,
  readRedeliveredPendingInputMedia,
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
  createDynamicSessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { isTemporaryStorageFailure } from "../config/sessions/storage-wait.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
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
  confirmPersistedRecording,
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
  UserTurnCommittedEntry,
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
  let acceptedPendingInputRunId: string | undefined;
  let acceptedPendingInputId: string | undefined;
  let acceptedPendingInputMedia: ReturnType<typeof readRedeliveredPendingInputMedia>;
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
    return next && !next.idempotencyKey
      ? { ...next, idempotencyKey: buildRunUserTurnIdempotencyKey(logicalTurnId) }
      : next;
  };

  const handlePersistenceError = (error: unknown) => {
    if (params.onPersistenceError) {
      try {
        params.onPersistenceError(error);
      } catch {}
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
      const collected = bindSessionPendingInputSources(sources, resolved);
      if (collected) {
        const renewal = prepareCollectedInputOrigin(collected);
        if (renewal) {
          await renewal;
        }
        adoptPendingInput(collected);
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
    if (!inputAlreadyAccepted && !acceptedPendingInputId && !params.pendingInputSources?.length) {
      cancelSelfSnooze(commit.anchor);
    }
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
  ): Promise<void> => {
    if (admissionReceipt) {
      return admissionWrite ?? Promise.resolve();
    }
    const admission: UserTurnTranscriptAdmissionReceipt =
      "logicalTurnId" in receipt ? receipt : { ...receipt, logicalTurnId, role: "user" };
    admissionReceipt = admission;
    admittedMessage = persistedMessage;
    const run = async () => audioKeyFailures.afterAdmission(admissionHandler?.(admission));
    admissionWrite = detached ? runInDetachedAsyncContext(run) : run();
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

  const stampSteer = async (runId: string, identity?: NativeSteerInputIdentity) =>
    admissionReceipt &&
    confirmPersistedSteerTargetRunId(admissionReceipt, runId, identity).then(
      (confirmed) => confirmed && refreshAdmission(confirmed.admission, confirmed.message),
      identity ? undefined : handlePersistenceError,
    );

  const admitRuntimeMessage = (
    receipt: TranscriptEntryAnchor | UserTurnTranscriptAdmissionReceipt,
    persistedMessage: PersistedUserTurnMessage,
    appended: boolean,
  ): Promise<void> => {
    if (appended) {
      notifyOriginalInputCommitted({ message: persistedMessage, anchor: receipt });
    }
    const admission = recordAdmission(receipt, persistedMessage, true);
    const runId = confirmedSteerTargetRunId;
    if (!runId) {
      return admission;
    }
    const stamped = admission.then(async () => {
      await runInDetachedAsyncContext(() => stampSteer(runId));
    });
    admissionWrite = stamped;
    stamped.catch(() => undefined);
    return stamped;
  };

  const resolveRuntimeAdmission = async (
    persistedMessage: PersistedUserTurnMessage,
    appended: boolean,
    committed: UserTurnCommittedEntry,
  ): Promise<void> => {
    const result = await resolveCommittedUserTurnTranscript(
      {
        appended,
        message: persistedMessage,
        messageId: committed.entryId,
        sessionEntry: undefined,
      },
      { ...committed.target, sessionEntry: undefined, logicalTurnId },
    );
    if (result && !admissionReceipt) {
      await admitRuntimeMessage(result.admission, result.message, appended);
    }
  };

  const waitForRuntimePersistence = async () => {
    if (runtimePersistencePromise) {
      try {
        await runtimePersistencePromise;
      } catch (error) {
        handlePersistenceError(error);
      }
    }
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
          await recordAdmission(result.admission, result.message);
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
                acceptCompletion(() => recordAdmission(result.admission, result.message));
              }
              notifyMessagePersisted(committed.message);
            },
          });
        if (pendingInput?.state === "queued" && pendingInput.runAsync) {
          try {
            return await pendingInput.runAsync(persist);
          } catch (error) {
            if (
              pendingInput.state === "queued" &&
              error instanceof Error &&
              error.message === "Session reader validation is no longer current"
            ) {
              return await pendingInput.runAsync(persist);
            }
            throw error;
          }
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
        if (!runtimePersisted && !persistedResult && message) {
          const admittedResult = await persistMessage(message, updateMode);
          if (admittedResult) {
            persistedResult = admittedResult;
            await recordAdmission(admittedResult.admission, admittedResult.message);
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
        await recordAdmission(result.admission, result.message);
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
      if (
        (committedInput || pendingInput || isTemporaryStorageFailure(error)) &&
        selfPersistencePromise === persistencePromise
      ) {
        selfPersistencePromise = undefined;
      }
      handlePersistenceError(error);
      throw error;
    }
  };
  const persistPrepared = (options: Parameters<typeof persistPreparedWithoutActor>[0]) => {
    return withSessionInputActor(inputActorBinding, () => persistPreparedWithoutActor(options));
  };
  const recorder: UserTurnTranscriptRecorder = {
    get message() {
      return message;
    },
    recordAudioApiKeyFailures: audioKeyFailures.record,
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
            acceptedPendingInputMedia = readRedeliveredPendingInputMedia(receipt);
            adoptPendingInput(receipt);
          };
          pendingInput = await stageUserTurnPendingInput(recorder, target, {
            ...options,
            runId,
            reattachInputId: acceptedPendingInputId,
            reattachMedia: acceptedPendingInputMedia,
            requestFingerprint: params.pendingInputRequestFingerprint,
            reclaimCancelledSourceTurn: params.reclaimCancelledSourceTurn,
            trackCompletion: params.trackInputCompletion,
            awaitsCommittedReply: params.awaitsCommittedReply,
            retryCancelled: options.retryCancelled,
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
        })().catch((error: unknown) => {
          if (
            recorder.prepareQueuedMessage &&
            !pendingInput &&
            !hasSqliteWorkerOutcomeUnknown(error)
          ) {
            staging = undefined;
          }
          throw error;
        });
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
    markSentToProvider: (assertCurrent) => {
      if (sentToProvider) {
        return;
      }
      assertCurrent?.();
      sentToProvider = true;
      const rewrite = admissionOwner.rewriteRecording;
      delete admissionOwner.rewriteRecording;
      if (params.onInputSubmitted) {
        try {
          void Promise.resolve(params.onInputSubmitted()).catch(handlePersistenceError);
        } catch (error) {
          handlePersistenceError(error);
        }
      }
      const revision = admittedMessage?.["__openclaw"]?.chatSendRuntime?.recordingRevision;
      if (blocked || !revision || !admissionReceipt || !admittedMessage?.excludeFromContext) {
        return;
      }
      admissionWrite = confirmPersistedRecording(
        admissionReceipt,
        revision,
        assertCurrent,
        rewrite,
      ).then((result) => {
        if (result) {
          refreshAdmission(result.admission, result.message);
          notifyOriginalInputCommitted({ anchor: result.admission, message: result.message });
        }
      }, handlePersistenceError);
    },
    markRuntimePersistencePending: (pending) => {
      runtimePersistencePromise = pending;
    },
    markRuntimePersisted: (persistedMessage, receipt, persistence) => {
      runtimePersistedMessage = persistedMessage;
      runtimePersisted = true;
      if (persistedMessage && receipt) {
        void admitRuntimeMessage(receipt, persistedMessage, persistence?.appended === true);
      } else if (persistedMessage && persistence?.committed && !admissionReceipt) {
        const { appended, committed } = persistence;
        admissionWrite = runInDetachedAsyncContext(() =>
          resolveRuntimeAdmission(persistedMessage, appended, committed),
        );
        void admissionWrite.catch(handlePersistenceError);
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
      if (pendingInput) {
        bindPendingChatRecovery(pendingInput, undefined);
      }
    },
    hasPersisted: () =>
      committedInput !== undefined || persistedResult !== undefined || runtimePersisted,
    isBlocked: () => blocked,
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
      recorder.markBlocked();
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
    if (
      !blocked &&
      pendingInput &&
      (!pendingInput.message.provenance || pendingInput.message.provenance.kind === "external_user")
    ) {
      bindPendingChatRecovery(pendingInput, admission.sessionLifecyclePatch?.resumeAfterRestart);
    }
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

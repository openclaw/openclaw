import { randomUUID } from "node:crypto";
import type { WorkerLiveEventParams } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  WORKER_TURN_STEER_EVENT,
  WORKER_TURN_STEER_NOW_EVENT,
  WORKER_TURN_STEER_WITHDRAW_EVENT,
  type WorkerTurnSteerFrame,
  type WorkerTurnSteerReceiptParams,
  type WorkerTurnSteerControlFrame,
  validateWorkerTurnSteerFrame,
} from "../../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import {
  MessageInjectionAcceptedUnconfirmedError,
  MessageInjectionClosedError,
  MessageInjectionTargetUnavailableError,
  MessageInjectionWithdrawnError,
  withMessageInjectionAdmission,
} from "../../auto-reply/reply/message-injection-authority.js";
import { captureSessionPendingInputWorkerCustody } from "../../config/sessions/session-accessor.sqlite-pending-inputs.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { logWarn } from "../../logger.js";
import { isMeaningfulMediaFact } from "../../media/media-facts.js";
import { hasPromptImageInput } from "../../media/prompt-image-input.js";
import type {
  ReplyBackendMessageInjection,
  ReplyBackendMessageInjectionV2,
  ReplyBackendQueueMessageOptions,
  ReplyBackendQueueMessageResult,
  ReplySteerNowResult,
} from "../../sessions/session-controller.backend-contracts.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { mergePreparedUserTurnMessageForRuntime } from "../../sessions/user-turn-transcript.message.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import type { CommittedAgentMessage } from "./transcript-commit.types.js";
import { boundedWorkerError } from "./worker-error.js";

type SteerResult = ReplyBackendQueueMessageResult | void;

/** Same wording as the Control UI's unconfirmed-steer notice; detail stays in Gateway logs. */
const STEER_UNCONFIRMED_MESSAGE =
  "Couldn’t confirm whether this message joined the reply. Check its position before trying again.";

type PendingSteer = {
  options: ReplyBackendQueueMessageOptions | undefined;
  prepared: PersistedUserTurnMessage | undefined;
  result: Deferred<SteerResult>;
  /** Admission-only callers return here: on the worker's queue receipt, or the final outcome. */
  admitted: Deferred<SteerResult>;
  /** Its frame left the Gateway; before this, nothing could have reached the worker. */
  sent?: true;
  /** The worker reports this input's queue state and answers withdrawal. */
  receipts?: true;
  acceptance?: boolean;
  waitingForTool: boolean;
  withdrawRequested?: "source_cancelled" | "transcript_commit_timeout";
  releaseAbort?: () => void;
  /** Its row entered a commit whose outcome this owner may not observe. */
  committing?: true;
};

type SteerSinkFrame = WorkerTurnSteerFrame | WorkerTurnSteerControlFrame;

/** The admitted pending input a committed steer row consumes in the same transcript write. */
export type WorkerSteerCustody = NonNullable<
  ReturnType<typeof captureSessionPendingInputWorkerCustody>
> & {
  /** The recorder's own current-authority scope, as a local write of this input uses. */
  withCurrent: <T>(run: () => T) => Promise<Awaited<T>>;
};

export type WorkerTurnSteering = ReturnType<typeof createWorkerTurnSteering>;

/**
 * Steering input for one worker run. The worker's committed user row is the only
 * consumption evidence; its terminal, which follows the final transcript flush,
 * proves the remaining inputs were never queued for the model. Receipt-capable
 * workers also report each input as queued, refused or withdrawn unused.
 */
export function createWorkerTurnSteering(params: {
  runId: string;
  /** Absent for a claim without a worker owner, which cannot be steered. */
  runEpoch: number | undefined;
  /** The admitted run still owns this session and has not been stopped. */
  isOpen: () => boolean;
}) {
  const { runEpoch } = params;
  const pending = new Map<string, PendingSteer>();
  let send: ((frame: SteerSinkFrame) => boolean) | undefined;
  let sendReceipts = false;
  let sendTiming = false;
  let finished: "clean" | "uncertain" | undefined;
  const canSteer = () => send !== undefined && finished === undefined && params.isOpen();

  const steer = async (
    text: string,
    options: ReplyBackendQueueMessageOptions | undefined,
    assertCurrent?: () => void,
    prepareCurrent?: () => Promise<void>,
  ): Promise<SteerResult> => {
    if (hasPromptImageInput(options) || options?.media?.some(isMeaningfulMediaFact)) {
      throw new MessageInjectionTargetUnavailableError(
        "Cloud worker steering does not accept attachments",
        "injection_unsupported",
      );
    }
    const steerIdentity = options?.queueIdentity ?? randomUUID();
    const existing = pending.get(steerIdentity);
    if (existing) {
      if (options?.waitForTranscriptCommit !== true) {
        return await existing.admitted.promise;
      }
      return await existing.result.promise;
    }
    if (options?.steeringTiming === "after-tool" && !sendTiming) {
      throw new MessageInjectionTargetUnavailableError(
        "This worker cannot wait for the current tool before delivering a message",
        "injection_unsupported",
      );
    }
    if (options?.abortSignal?.aborted) {
      throw new MessageInjectionTargetUnavailableError(
        "queued steering message was cancelled before acceptance",
        "source_cancelled",
      );
    }
    if (
      runEpoch === undefined ||
      !canSteer() ||
      Buffer.byteLength(text, "utf8") > WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES
    ) {
      throw new MessageInjectionClosedError();
    }
    const context = options?.currentInboundContext;
    const frame: WorkerTurnSteerFrame = {
      type: "event",
      event: WORKER_TURN_STEER_EVENT,
      payload: {
        runEpoch,
        runId: params.runId,
        steerIdentity,
        text,
        ...(options?.steeringTiming ? { steeringTiming: options.steeringTiming } : {}),
        ...(context
          ? {
              runtimeContext: context.fragments ?? [
                { kind: "conversation-data" as const, text: context.text },
              ],
            }
          : {}),
      },
    };
    // The worker's socket refuses an oversized message, so the encoded event must fit before it counts as sent.
    if (
      !validateWorkerTurnSteerFrame(frame) ||
      Buffer.byteLength(JSON.stringify(frame), "utf8") > WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES
    ) {
      throw new MessageInjectionClosedError();
    }
    // The delivery deadline covers preparation, as the local queue's does.
    const deadlineMs = options?.waitForTranscriptCommit ? options.deliveryTimeoutMs : undefined;
    const deadlineAt = deadlineMs === undefined ? undefined : Date.now() + Math.max(1, deadlineMs);
    const entry: PendingSteer = {
      options,
      waitingForTool: options?.steeringTiming === "after-tool",
      prepared: undefined,
      result: createDeferredCore(),
      admitted: createDeferredCore(),
    };
    // A repeated submission shares this outcome; the first caller observes its own rejection.
    entry.result.promise.catch(() => undefined);
    entry.admitted.promise.catch(() => undefined);
    pending.set(steerIdentity, entry);
    try {
      entry.prepared = await options?.userTurnTranscriptRecorder?.resolveMessage();
      await withMessageInjectionAdmission(prepareCurrent, () => {
        assertCurrent?.();
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
          throw withdrawnError("transcript_commit_timeout");
        }
        if (pending.get(steerIdentity) !== entry || !canSteer() || !send?.(frame)) {
          throw new MessageInjectionClosedError();
        }
        entry.sent = true;
        if (sendReceipts) {
          entry.receipts = true;
        }
      });
    } catch (error) {
      // Like a local queue, a sent input stays owned when admission cleanup fails: its
      // commit still consumes the pending input, and the caller sees it as unconfirmed.
      if (
        pending.get(steerIdentity) === entry &&
        !(error instanceof MessageInjectionAcceptedUnconfirmedError)
      ) {
        pending.delete(steerIdentity);
      }
      reportAcceptance(entry, false);
      entry.admitted.reject(error);
      entry.result.reject(error);
      throw error;
    }
    if (entry.receipts) {
      // Only the worker can withdraw a delivered input; its answer decides the outcome.
      const signal = options?.abortSignal;
      const onAbort = () => withdraw(steerIdentity, entry, "source_cancelled");
      // An explicit delivery deadline withdraws the same exact input; only removal falls back.
      const deadline =
        deadlineAt === undefined
          ? undefined
          : setTimeout(
              () => withdraw(steerIdentity, entry, "transcript_commit_timeout"),
              Math.max(1, deadlineAt - Date.now()),
            );
      deadline?.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.releaseAbort = () => {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal?.aborted) {
        onAbort();
      }
    } else {
      // An older worker sends no receipt: delivery is admission, and the frame cannot be recalled.
      reportAcceptance(entry, true);
      entry.admitted.resolve(undefined);
    }
    // Admission-only callers own a receipt then; this owner still settles commit or withdrawal.
    if (options?.waitForTranscriptCommit !== true) {
      return await entry.admitted.promise;
    }
    return await entry.result.promise;
  };

  const reportAcceptance = (entry: PendingSteer, accepted: boolean) => {
    if (entry.acceptance === undefined) {
      entry.acceptance = accepted;
      entry.options?.onQueueAccepted?.(accepted);
    }
  };

  const withdraw = (
    steerIdentity: string,
    entry: PendingSteer,
    reason: NonNullable<PendingSteer["withdrawRequested"]>,
  ) => {
    if (pending.get(steerIdentity) !== entry || entry.withdrawRequested) {
      return;
    }
    entry.withdrawRequested = reason;
    sendWithdraw(steerIdentity);
  };

  // A lost withdraw leaves the input to its commit or the run's terminal; a reattached
  // worker of the same run is asked again, and answers a repeated one as not withdrawn.
  const sendWithdraw = (steerIdentity: string) => {
    if (runEpoch !== undefined) {
      send?.({
        type: "event",
        event: WORKER_TURN_STEER_WITHDRAW_EVENT,
        payload: { runEpoch, runId: params.runId, steerIdentity },
      });
    }
  };

  const settle = (entry: PendingSteer, result: SteerResult | Error) => {
    entry.releaseAbort?.();
    // An unproven outcome was possibly taken, so no caller may resend it.
    reportAcceptance(entry, !(result instanceof Error));
    try {
      entry.options?.onQueueSettled?.();
    } finally {
      for (const deferred of [entry.admitted, entry.result]) {
        if (result instanceof Error) {
          deferred.reject(result);
        } else {
          deferred.resolve(result);
        }
      }
    }
  };

  const pendingQueue = (identity: string) => {
    const entry = pending.get(identity);
    return entry?.receipts &&
      entry.acceptance &&
      sendTiming &&
      entry.waitingForTool &&
      !entry.committing &&
      !entry.withdrawRequested &&
      canSteer()
      ? entry
      : undefined;
  };

  return {
    messageInjection: {
      version: 2,
      queuedSteer: "in-turn",
      isAvailable: canSteer,
      steerNow: {
        read: (identity, queued) =>
          queued
            ? { status: "blocked", tools: [] }
            : pendingQueue(identity)
              ? { status: "available", tools: [] }
              : undefined,
        send(identity): ReplySteerNowResult {
          const entry = pendingQueue(identity);
          if (runEpoch === undefined || !entry) {
            return { status: "settled", tools: [] };
          }
          const sent = send?.({
            type: "event",
            event: WORKER_TURN_STEER_NOW_EVENT,
            payload: { runEpoch, runId: params.runId, steerIdentity: identity },
          });
          if (sent) {
            entry.waitingForTool = false;
          }
          return { status: sent ? "interrupted" : "settled", tools: [] };
        },
      },
      queueMessage: (text, options, assertCurrent) => steer(text, options, assertCurrent),
      queueMessageAsync: (text, options, preparation) =>
        steer(text, options, preparation.assertCurrent, preparation.prepareCurrent),
    } satisfies ReplyBackendMessageInjectionV2,
    legacyMessageInjection: {
      isAvailable: canSteer,
      queueMessage: (text, options) => steer(text, options),
    } satisfies ReplyBackendMessageInjection,

    attach(
      sink: (frame: SteerSinkFrame) => boolean,
      receipts: boolean,
      timing = false,
    ): () => void {
      send = sink;
      sendReceipts = receipts;
      sendTiming = timing;
      if (receipts) {
        // Only the outstanding withdrawal is repeated: never the input, nor one being committed.
        for (const [steerIdentity, entry] of pending) {
          if (entry.receipts && entry.withdrawRequested && !entry.committing) {
            sendWithdraw(steerIdentity);
          }
        }
      }
      return () => {
        if (send === sink) {
          send = undefined;
          sendReceipts = false;
          sendTiming = false;
        }
      };
    },

    /**
     * The attached run's report for one delivered input, admitted by the worker's run lease;
     * a repeated receipt is ignored.
     */
    receive(receipt: Pick<WorkerTurnSteerReceiptParams, "steerIdentity" | "state">): void {
      const entry = pending.get(receipt.steerIdentity);
      if (!entry?.receipts) {
        return;
      }
      switch (receipt.state) {
        case "queued":
          if (entry.acceptance === undefined) {
            reportAcceptance(entry, true);
            if (entry.options?.waitForTranscriptCommit !== true) {
              // Like a local admission-only receipt, the returned caller no longer cancels it.
              entry.releaseAbort?.();
            }
            entry.admitted.resolve(undefined);
          }
          break;
        case "not_withdrawn":
          // The model already took it: its commit or the run's terminal decides.
          break;
        case "refused":
          pending.delete(receipt.steerIdentity);
          settle(entry, new MessageInjectionClosedError());
          break;
        case "withdrawn":
          pending.delete(receipt.steerIdentity);
          settle(entry, withdrawnError(entry.withdrawRequested));
      }
    },

    /** The worker emits its terminal only after flushing every committed row. */
    observe(event: WorkerLiveEventParams["event"]): void {
      if (event.kind === "lifecycle" && event.payload.phase !== "start") {
        // An aborted worker may drop rows it had not submitted, so that terminal proves nothing.
        finished ??=
          event.payload.phase === "finishing" && !event.payload.aborted ? "clean" : "uncertain";
      }
    },

    /**
     * The canonical row: the prepared channel turn on the worker's clock. An input with
     * admitted pending custody keeps its original key so the same write consumes it; any
     * other prepared input keeps its durable key, as its local write does.
     */
    prepareCommittedMessage(
      steerIdentity: string,
      message: CommittedAgentMessage,
    ): { message: CommittedAgentMessage; custody?: WorkerSteerCustody } {
      const entry = pending.get(steerIdentity);
      if (!entry) {
        return { message };
      }
      entry.committing = true;
      let custody: WorkerSteerCustody | undefined;
      const recorder = entry.options?.userTurnTranscriptRecorder;
      try {
        const captured = recorder?.withPendingInput?.(captureSessionPendingInputWorkerCustody);
        custody = captured && {
          ...captured,
          withCurrent: async <T>(run: () => T): Promise<Awaited<T>> =>
            recorder?.withPendingInputCurrent
              ? await recorder.withPendingInputCurrent(run)
              : await run(),
        };
      } catch (error) {
        // Ended custody cannot be consumed; the worker's row still records what the model took.
        logWarn(`Cloud worker steering custody was not current: ${boundedWorkerError(error)}`);
      }
      return {
        message: mergeSteer(entry.prepared, message, custody?.facts.idempotencyKey),
        ...(custody ? { custody } : {}),
      };
    },

    /** Commit replay repeats this as a no-op. */
    async settleCommitted(
      steerIdentity: string,
      message: CommittedAgentMessage,
      readAnchor: () => Promise<TranscriptEntryAnchor | undefined>,
    ): Promise<void> {
      const entry = pending.get(steerIdentity);
      if (!entry) {
        return;
      }
      // The commit is proven; owner close during the anchor read must not withdraw it.
      pending.delete(steerIdentity);
      let result: SteerResult = undefined;
      const recorder = entry.options?.userTurnTranscriptRecorder;
      try {
        if (recorder) {
          const anchor = await readAnchor();
          if (!anchor) {
            throw new Error("committed steering row is not on the active transcript");
          }
          const row = mergeSteer(entry.prepared, message);
          if (row.role !== "user") {
            throw new Error("committed steering row is not a user message");
          }
          recorder.markRuntimePersisted(row, anchor, {
            appended: true,
          });
        }
      } catch (error) {
        // The worker's row is the transcript entry; fallback persistence would duplicate it.
        recorder?.markBlocked();
        logWarn(`Cloud worker steering commit was not confirmed: ${boundedWorkerError(error)}`);
        result = { transcriptCommit: "unconfirmed", errorMessage: STEER_UNCONFIRMED_MESSAGE };
      }
      settle(entry, result);
    },

    /** Unsent or known-unused input falls back once; an unproven outcome is never replayed. */
    close(): void {
      send = undefined;
      const clean = finished === "clean";
      const entries = [...pending.values()];
      pending.clear();
      let failure: { error: unknown } | undefined;
      for (const entry of entries) {
        try {
          if (!clean && entry.committing) {
            entry.options?.userTurnTranscriptRecorder?.markBlocked();
          }
          if (!entry.sent) {
            settle(entry, new MessageInjectionClosedError());
            continue;
          }
          // Unused at a clean terminal: settled as its withdrawal would have, so a cancelled
          // input whose receipt was lost still never falls back.
          settle(
            entry,
            clean
              ? withdrawnError(entry.withdrawRequested)
              : { transcriptCommit: "unconfirmed", errorMessage: STEER_UNCONFIRMED_MESSAGE },
          );
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure) {
        throw failure.error;
      }
    },
  };
}

function withdrawnError(requested: PendingSteer["withdrawRequested"]) {
  if (requested === "source_cancelled") {
    return new MessageInjectionWithdrawnError(
      "queued steering message was cancelled before delivery",
      requested,
    );
  }
  if (requested === "transcript_commit_timeout") {
    return new MessageInjectionWithdrawnError(
      "queued steering message was not committed to the transcript before timeout",
      requested,
    );
  }
  return new MessageInjectionWithdrawnError(
    "cloud worker turn ended before using steering input",
    "session_ended",
  );
}

function mergeSteer(
  prepared: PersistedUserTurnMessage | undefined,
  message: CommittedAgentMessage,
  pendingKey?: string,
): CommittedAgentMessage {
  const merged = mergePreparedUserTurnMessageForRuntime({
    runtimeMessage: message,
    preparedMessage: prepared,
  });
  return merged.role === "user"
    ? {
        ...merged,
        idempotencyKey: pendingKey ?? prepared?.idempotencyKey ?? message.idempotencyKey,
        timestamp: message.timestamp,
      }
    : message;
}

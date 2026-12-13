import {
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import {
  MessageInjectionAcceptedUnconfirmedError,
  MessageInjectionWithdrawnError,
  MessageInjectionTargetUnavailableError,
  type MessageInjectionRuntimeReason,
} from "../../../auto-reply/reply/message-injection-authority.js";
import { toErrorObject } from "../../../infra/errors.js";
import type { UserMessage } from "../../../llm/types.js";
import { hasPromptImageInput } from "../../../media/prompt-image-input.js";
import type { ReplyBackendMessageInjectionV2 } from "../../../sessions/session-controller.backend-contracts.js";
import { runBestEffortCallback } from "../../embedded-agent-subscribe.callback.js";
import {
  cancelPendingAgentQuestionForSession,
  claimPendingAgentQuestionAnswer,
} from "../../harness/gateway-question.js";
import type { AgentSession } from "../../sessions/index.js";
import { retireQueuedUserMessage } from "../../sessions/queued-user-message-retirement.js";
import {
  getSteeringMessageIdentity,
  subscribeSteeringMessagePersistenceFailure,
} from "../../sessions/steering-message-identity.js";
import { log } from "../logger.js";
import type {
  EmbeddedAgentQueueMessageOptions,
  EmbeddedAgentQueueMessageResult,
} from "../run-state.js";
import { SESSIONS_YIELD_ABORT_REASON } from "./attempt-sessions-yield.js";
import type { EmbeddedAttemptSteeringAdmission } from "./attempt-steering-admission.js";

type SteeringClosure = Pick<
  EmbeddedAttemptSteeringAdmission,
  "closedSignal" | "withdrawnYieldMail"
>;

type EmbeddedAgentActiveSessionSteerTarget = {
  agent?: Partial<
    Pick<AgentSession["agent"], "cancelSteeringMessage" | "getToolInterruptionStatus">
  >;
  steer: AgentSession["steer"];
  subscribe: AgentSession["subscribe"];
};

/** Control only the queued input held by this exact active session. */
export function createPendingSteerToolControl(
  activeSession: Pick<AgentSession, "agent">,
  isCurrent: () => boolean,
): NonNullable<ReplyBackendMessageInjectionV2["steerNow"]> {
  const isPending = (queueIdentity: string, queuedFollowup?: boolean) =>
    isCurrent() &&
    (queuedFollowup ||
      activeSession.agent.hasPendingSteeringMessage(
        (message) => getSteeringMessageIdentity(message) === queueIdentity,
      ));
  return {
    read: (queueIdentity, queuedFollowup) => {
      if (!isPending(queueIdentity, queuedFollowup)) {
        return undefined;
      }
      // No running tool means a model request: the steer still waits, for the next model turn.
      const { interruptible, blocked } = activeSession.agent.getToolInterruptionStatus();
      return {
        status: blocked.length || !interruptible.length ? "blocked" : "available",
        tools: (blocked.length ? blocked : interruptible).map((tool) => tool.toolName),
      };
    },
    send: (queueIdentity) => {
      if (!isPending(queueIdentity)) {
        return { status: "settled", tools: [] };
      }
      const result = activeSession.agent.interruptTools();
      return { status: result.status, tools: result.tools.map((tool) => tool.toolName) };
    },
  };
}

class EmbeddedSteeringAcceptedUnconfirmedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmbeddedSteeringAcceptedUnconfirmedError";
  }
}

function hasAcceptedSteeringCustody(error: unknown): boolean {
  return collectErrorGraphCandidates(error, readErrorCauses).some(
    (candidate) => candidate instanceof MessageInjectionAcceptedUnconfirmedError,
  );
}

function notifyQueueObserver(callback: (() => void) | undefined): void {
  runBestEffortCallback({ callback: () => callback?.(), label: "queued steering", log });
}

/**
 * Removes one pending steered user message from both the runtime queue and its
 * exact identity-owned display entry.
 */
async function cancelQueuedSteeringMessage(
  activeSession: EmbeddedAgentActiveSessionSteerTarget,
  queueIdentity: string,
  withdrawnYieldMail?: UserMessage[],
): Promise<boolean> {
  const cancelSteeringMessage = activeSession.agent?.cancelSteeringMessage;
  if (!cancelSteeringMessage) {
    return false;
  }
  const message = cancelSteeringMessage.call(
    activeSession.agent,
    (queuedMessage) => getSteeringMessageIdentity(queuedMessage) === queueIdentity,
  );
  if (!message) {
    return false;
  }
  try {
    if (!retireQueuedUserMessage(message)) {
      log.warn("failed to retire queued steering display entry during cancellation");
    }
  } catch (error) {
    // Runtime ownership is already retired; a display cleanup failure must not
    // leave the same user turn eligible for both the old queue and its replay.
    log.warn(`failed to retire queued steering display entry: ${String(error)}`);
  }
  if (message.role === "user") {
    withdrawnYieldMail?.push(message);
  }
  return true;
}

/**
 * Tracks one steer until commit or terminal cleanup. Admission-only receipts
 * resolve after enqueue, but retain exact-message cleanup until the run ends.
 * Only explicit delivery deadlines withdraw input before the receiving run ends.
 */
async function steerWithTranscriptLifecycle(
  activeSession: EmbeddedAgentActiveSessionSteerTarget,
  text: string,
  options: EmbeddedAgentQueueMessageOptions,
  canInject?: () => boolean,
  prepareInjection?: () => Promise<void>,
  onAccepted?: () => void,
  admission?: SteeringClosure,
): Promise<void> {
  const {
    abortSignal,
    onQueueAccepted,
    onQueueSettled,
    waitForTranscriptCommit,
    images,
    userTurnTranscriptRecorder,
    media,
    imageOrder,
    currentInboundContext,
    queueIdentity = crypto.randomUUID(),
  } = options;
  const closedSignal = admission?.closedSignal;
  const timeoutMs = options.deliveryTimeoutMs;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let accepted = false;
    let abortRequested = abortSignal?.aborted === true;
    let acceptanceReported = false;
    let cancellation: Promise<boolean> | undefined;
    let acceptanceOpen = true;
    const reportAcceptance = (value: boolean) => {
      if (acceptanceReported) {
        return;
      }
      acceptanceReported = true;
      notifyQueueObserver(() => onQueueAccepted?.(value));
    };
    const reportRejection = () => {
      if (!accepted) {
        reportAcceptance(false);
      }
    };
    const finish = (err?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      notifyQueueObserver(unsubscribe);
      notifyQueueObserver(unsubscribePersistenceFailure);
      abortSignal?.removeEventListener("abort", onAbort);
      closedSignal?.removeEventListener("abort", onClosed);
      notifyQueueObserver(onQueueSettled);
      if (err !== undefined) {
        reject(toErrorObject(err, "Non-Error rejection"));
        return;
      }
      resolve();
    };
    const rejectAfterCancellation = (
      message: string,
      runtimeReason: MessageInjectionRuntimeReason,
    ) => {
      acceptanceOpen = false;
      // Cancellation is best-effort but must finish before rejecting so callers
      // do not return while a stale queued message can leak into the next turn.
      const yieldMail =
        runtimeReason === "steering_closed" &&
        accepted &&
        waitForTranscriptCommit === false &&
        admission?.closedSignal.reason === SESSIONS_YIELD_ABORT_REASON &&
        userTurnTranscriptRecorder?.message?.provenance?.sourceTool === "sessions_send"
          ? admission.withdrawnYieldMail
          : undefined;
      cancellation ??= cancelQueuedSteeringMessage(activeSession, queueIdentity, yieldMail).then(
        async (removed) => {
          if (!removed) {
            // Queue installation precedes admission cleanup. A missing message
            // cannot prove withdrawal until that independent admission settles.
            await steering.catch((error: unknown) => {
              accepted ||= hasAcceptedSteeringCustody(error);
            });
          }
          if (!removed && accepted) {
            log.warn("failed to find queued steering message for cancellation");
            throw new EmbeddedSteeringAcceptedUnconfirmedError(message);
          }
          return removed;
        },
      );
      void cancellation.then(
        (removed) => {
          reportRejection();
          finish(
            removed
              ? new MessageInjectionWithdrawnError(message, runtimeReason)
              : new MessageInjectionTargetUnavailableError(message, runtimeReason),
          );
        },
        (error: unknown) => {
          if (!(error instanceof EmbeddedSteeringAcceptedUnconfirmedError)) {
            log.warn(`failed to cancel queued steering message: ${String(error)}`);
          }
          reportRejection();
          finish(
            error instanceof EmbeddedSteeringAcceptedUnconfirmedError
              ? error
              : accepted
                ? new EmbeddedSteeringAcceptedUnconfirmedError(message, { cause: error })
                : new Error(message, { cause: error }),
          );
        },
      );
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => {
              const tools = activeSession.agent?.getToolInterruptionStatus?.();
              rejectAfterCancellation(
                "queued steering message was not committed to the transcript before timeout",
                tools && (tools.interruptible.length > 0 || tools.blocked.length > 0)
                  ? "tool_boundary_timeout"
                  : "transcript_commit_timeout",
              );
            },
            Math.max(1, timeoutMs),
          );
    timer?.unref();
    const unsubscribe: (() => void) | undefined = activeSession.subscribe((event) => {
      if (
        event.type === "message_end" &&
        getSteeringMessageIdentity(event.message) === queueIdentity
      ) {
        accepted = true;
        finish();
        return;
      }
      const type = event.type;
      if (type === "agent_settled" || type === "agent_handoff") {
        const handedOff = type === "agent_handoff";
        const message = `active session ${handedOff ? "handed off" : "ended"} before queued steering message was committed to the transcript`;
        // Terminal state closes admission and owns exact queue cleanup even when
        // steer() enqueued synchronously but its Promise has not settled yet.
        rejectAfterCancellation(message, handedOff ? "session_handoff" : "session_ended");
      }
    });
    const unsubscribePersistenceFailure = subscribeSteeringMessagePersistenceFailure(
      queueIdentity,
      (error) => {
        acceptanceOpen = false;
        void steering.then(
          () => {
            if (settled) {
              return;
            }
            accepted = true;
            reportAcceptance(true);
            finish(error);
          },
          (admissionError: unknown) => {
            if (settled) {
              return;
            }
            accepted ||=
              hasAcceptedSteeringCustody(admissionError) || hasAcceptedSteeringCustody(error);
            reportRejection();
            finish(
              new AggregateError(
                [error, admissionError],
                toErrorObject(error, "Steering persistence failed").message,
                { cause: error },
              ),
            );
          },
        );
      },
    );
    if (abortRequested || closedSignal?.aborted) {
      acceptanceOpen = false;
      reportAcceptance(false);
      finish(
        new MessageInjectionTargetUnavailableError(
          closedSignal?.aborted
            ? "active session is finalizing"
            : "queued steering message was cancelled before acceptance",
          closedSignal?.aborted ? "steering_closed" : "source_cancelled",
        ),
      );
      return;
    }
    const steering = activeSession.steer(
      text,
      images,
      userTurnTranscriptRecorder,
      media,
      imageOrder,
      queueIdentity,
      () => acceptanceOpen && (canInject?.() ?? true),
      currentInboundContext,
      prepareInjection,
      onAccepted,
    );
    void steering.then(
      () => {
        accepted = true;
        if (!acceptanceOpen) {
          return;
        }
        reportAcceptance(true);
        if (abortRequested) {
          rejectAfterCancellation(
            "queued steering message was cancelled before delivery",
            "source_cancelled",
          );
        } else if (waitForTranscriptCommit !== true && acceptanceOpen) {
          // The caller now owns an admission receipt. Only the receiving run
          // owns later consumption or withdrawal; do not retain a global failure
          // listener or the completed caller's abort signal after this point.
          clearTimeout(timer);
          unsubscribePersistenceFailure();
          abortSignal?.removeEventListener("abort", onAbort);
          resolve();
        }
      },
      (err: unknown) => {
        accepted ||= hasAcceptedSteeringCustody(err);
        if (!acceptanceOpen) {
          return;
        }
        reportRejection();
        finish(err);
      },
    );
    function onAbort() {
      abortRequested = true;
      rejectAfterCancellation(
        `queued steering message was cancelled before ${accepted ? "delivery" : "acceptance"}`,
        "source_cancelled",
      );
    }
    function onClosed() {
      rejectAfterCancellation(
        "active session stopped accepting steering before queued steering message was committed to the transcript",
        "steering_closed",
      );
    }
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    // Receiving-run closure still owns withdrawal after admission-only callers
    // have returned and released their own cancellation signal.
    closedSignal?.addEventListener("abort", onClosed, { once: true });
    if (closedSignal?.aborted) {
      onClosed();
    }
  });
}

function resolveQuestionAuthority(
  canInject: (() => boolean) | undefined,
  authority: Parameters<typeof claimPendingAgentQuestionAnswer>[0]["authority"],
) {
  return (
    authority ??
    (canInject
      ? {
          kind: "run" as const,
          assertCurrent: () => {
            if (!canInject()) {
              throw new Error("active session is finalizing");
            }
          },
        }
      : undefined)
  );
}

export async function steerActiveSessionWithOptionalDeliveryWait(
  activeSession: EmbeddedAgentActiveSessionSteerTarget,
  text: string,
  options: EmbeddedAgentQueueMessageOptions | undefined,
  sessionKey?: string,
  canInject?: () => boolean,
  authority?: Parameters<typeof claimPendingAgentQuestionAnswer>[0]["authority"],
  prepareInjection?: () => Promise<void>,
  onAccepted?: () => void,
  admission?: SteeringClosure,
): Promise<void | EmbeddedAgentQueueMessageResult> {
  const isInboundUserMessage = options?.isInboundUserMessage === true;
  const mayAnswerPendingQuestion = options?.allowPendingUserInputAnswer !== false;
  const isPlainTextAnswer = !hasPromptImageInput(options);
  if (isInboundUserMessage && mayAnswerPendingQuestion && !isPlainTextAnswer) {
    try {
      await cancelPendingAgentQuestionForSession({
        sessionKey,
        resolvedBy: "image-reply",
        authority: resolveQuestionAuthority(canInject, authority),
      });
    } catch (error) {
      if (canInject && !canInject()) {
        throw error;
      }
      if (error instanceof Error && error.name === "QuestionDispatchRefusedError") {
        throw error;
      }
      log.warn(`failed to cancel ask_user before image steering: ${String(error)}`);
    }
  }
  // Non-user steering must install its transcript listener synchronously; an
  // unnecessary await here lets callers emit before subscribe() runs.
  if (
    isInboundUserMessage &&
    mayAnswerPendingQuestion &&
    isPlainTextAnswer &&
    (await claimEmbeddedPendingUserInputAnswer(text, options, sessionKey, canInject, authority))
  ) {
    onAccepted?.();
    notifyQueueObserver(() => options?.onQueueAccepted?.(true));
    notifyQueueObserver(options?.onQueueSettled);
    return;
  }
  if (!options || (options.waitForTranscriptCommit === undefined && !options.onQueueSettled)) {
    try {
      await activeSession.steer(
        text,
        options?.images,
        options?.userTurnTranscriptRecorder,
        options?.media,
        options?.imageOrder,
        options?.queueIdentity,
        canInject,
        options?.currentInboundContext,
        prepareInjection,
        onAccepted,
      );
    } catch (error) {
      if (!hasAcceptedSteeringCustody(error)) {
        notifyQueueObserver(() => options?.onQueueAccepted?.(false));
      }
      throw error;
    }
    notifyQueueObserver(() => options?.onQueueAccepted?.(true));
    return;
  }
  try {
    await steerWithTranscriptLifecycle(
      activeSession,
      text,
      options,
      canInject,
      prepareInjection,
      onAccepted,
      admission,
    );
  } catch (error) {
    if (error instanceof EmbeddedSteeringAcceptedUnconfirmedError) {
      return { transcriptCommit: "unconfirmed", errorMessage: error.message };
    }
    throw error;
  }
}

// Attempt claims allow legacy steering and preserve supplied run or source-bound authority.
export async function claimEmbeddedPendingUserInputAnswer(
  text: string,
  options: EmbeddedAgentQueueMessageOptions | undefined,
  sessionKey?: string,
  canInject?: () => boolean,
  authority?: Parameters<typeof claimPendingAgentQuestionAnswer>[0]["authority"],
): Promise<boolean> {
  if (
    options?.isInboundUserMessage !== true ||
    options.allowPendingUserInputAnswer === false ||
    hasPromptImageInput(options)
  ) {
    return false;
  }
  return await claimPendingAgentQuestionAnswer({
    sessionKey,
    text,
    authority: resolveQuestionAuthority(canInject, authority),
    sourceRecorder: options.userTurnTranscriptRecorder,
  });
}

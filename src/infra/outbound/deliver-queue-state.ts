import type {
  CommandReplyPages,
  PreparedTextOutcome,
  PreparedTextSender,
} from "../../channels/message/command-reply-pages.types.js";
// Persists queue state around the irreversible platform-send boundary.
import { createChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { DeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import {
  findPlatformMessageRejectedError,
  isAmbiguousDeliveryTransportError,
  isProvenDeliveryNotSentError,
  resolveDeliveryNotSentRetryability,
} from "../delivery-recovery.shared.js";
import { formatErrorMessage } from "../errors.js";
import { OutboundHandoffRejectedError } from "./deliver-handoff.js";
import {
  OutboundDeliveryError,
  type OutboundDeliveryQueuePolicy,
  type OutboundDeliveryResult,
  type OutboundPayloadDeliveryOutcome,
  type PlatformMessageNotDispatchedError,
  type PlatformSendRoute,
} from "./deliver-types.js";
import { settleDurableDelivery, type ConversationDeliveryTarget } from "./delivery-completion.js";
import { retireUnsentDelivery } from "./delivery-queue-ack.js";
import { collectEntrySpoolPaths, releaseSpoolArtifacts } from "./delivery-queue-media-spool.js";
import {
  ackDelivery,
  failDelivery,
  failDeliveryAfterPlatformSend,
  failDeliveryBeforePlatformSend,
  finalizeDeliveryFailureSettlement,
  loadPendingDelivery,
  markDeliveryPlatformOutcomeUnknown,
  markDeliveryPlatformSendAttemptStarted,
  moveToFailed,
  stageDeliveryFailureSettlement,
} from "./delivery-queue-storage.js";
import type { DeliveryFailureSettlement, QueuedDelivery } from "./delivery-queue-types.js";
import { isFormattedCommandPage, preparedOutboundPayloads } from "./prepared-batch.js";

const log = createSubsystemLogger("outbound/deliver");

export type QueuedPostSendState = "marked" | "acked" | "failed";

export type QueuedPreSendState = "marked" | "acked";

type QueuedDeliveryFailureRecorder = (
  id: string,
  error: string,
  stateDir?: string,
  expectedPlatformSendAttemptId?: string | null,
) => Promise<void>;

/** Private attempt state: never put it on a plugin context or custom recovery callback. */
export function createCommandPageProgress(initial: CommandReplyPages) {
  let plan = initial;
  let failure: unknown;
  let observingCheckpoint = false;
  return {
    observingCheckpoint: () => observingCheckpoint,
    pending: () => plan.remaining.length !== 0,
    incomplete: () => !plan.remaining.length && Boolean(plan.skipped),
    failure: () => failure,
    async drain(
      owner: { queueId: string; stateDir?: string; claimId?: string | null },
      context: DeliveryQueueStateContext | undefined,
      sendPart: PreparedTextSender<OutboundDeliveryResult>,
      onAccepted: (result: OutboundDeliveryResult) => Promise<void>,
    ) {
      const claimId = owner.claimId;
      if (!claimId) {
        throw new Error("Missing command reply send claim");
      }
      const ids = new Set<string>();
      while (plan.remaining.length) {
        const head = plan.remaining[0]!;
        const { fallback: _savedFallback, ...page } = head;
        const skipped = plan.skipped ?? 0;
        const position = plan.accepted + skipped;
        const expectedFormatted = isFormattedCommandPage(head);
        let step: PreparedTextOutcome<OutboundDeliveryResult>;
        try {
          step = await sendPart({
            page,
            accepted: plan.accepted,
            skipped,
            remainingCount: plan.remaining.length,
            transcriptMessageId: plan.transcriptMessageId,
          });
        } catch (error) {
          failure = error;
          throw error;
        }
        if (
          step.kind === "sent" &&
          (step.result.channel !== "telegram" ||
            step.result.outcome === "not_sent" ||
            !/^[1-9]\d*$/u.test(step.result.messageId) ||
            ids.has(step.result.messageId))
        ) {
          throw new Error("Invalid physical Telegram command receipt");
        }
        // No provider-supplied replacement text: the next part always comes from the committed row.
        try {
          const next = await executeDeliveryQueueOperation(context, owner.stateDir, {
            type: "deliveryQueue.mutateOutbound",
            input: {
              kind: "page-result",
              id: owner.queueId,
              expectedPlatformSendAttemptId: claimId,
              position,
              expectedFormatted,
              ...(step.kind === "sent"
                ? { outcome: "sent", messageId: step.result.messageId }
                : { outcome: step.kind }),
            },
          });
          if (!next) {
            throw new Error("Missing command page checkpoint receipt");
          }
          plan = next;
        } catch (error) {
          if (step.kind !== "sent") {
            throw error;
          }
          const { result } = step;
          throw new OutboundDeliveryError(formatErrorMessage(error), {
            cause: createChannelPartialDeliveryError(error, {
              visibleReplySent: true,
              messageIds: [result.messageId],
              receipt: result.receipt,
            }),
            stage: "queue",
            results: [result],
          });
        }
        if (step.kind === "sent") {
          ids.add(step.result.messageId);
          observingCheckpoint = true;
          await onAccepted(step.result);
          await step.afterCheckpoint?.();
          observingCheckpoint = false;
        }
      }
      if (plan.skipped) {
        throw new Error(`Telegram command delivery incomplete: ${plan.skipped} page(s) not sent`);
      }
    },
  };
}
export type CommandPageProgress = ReturnType<typeof createCommandPageProgress>;

/** Keeps live and recovered queue transitions on the same producer claim. */
export function createQueuedDeliveryOwner(
  params: {
    queueId: string;
    stateDir?: string;
    expectedPlatformSendAttemptId?: string | null;
    commandProgress?: CommandPageProgress;
    signal?: AbortSignal;
  },
  context?: DeliveryQueueStateContext,
) {
  let custody: "held" | "released" = "held";
  const owner = {
    queueId: params.queueId,
    stateDir: context?.stateDir ?? params.stateDir,
    claimId: params.expectedPlatformSendAttemptId,
    // Lease cancellation fences unsent work; a concrete receipt retires this
    // local gate while canonical settlement continues to check the exact claim.
    signal: params.signal,
    get custody() {
      return custody;
    },
    project(
      error: unknown,
      evidence?: Omit<ConstructorParameters<typeof OutboundDeliveryError>[1], "cause">,
    ): OutboundDeliveryError {
      const failure =
        error instanceof OutboundDeliveryError
          ? error
          : new OutboundDeliveryError(formatErrorMessage(error), {
              cause: error,
              ...evidence,
            });
      failure.queueCustody = custody;
      return failure;
    },
    async retireUnsent(terminalOutcome?: "failed"): ReturnType<typeof retireUnsentDelivery> {
      owner.signal?.throwIfAborted();
      if (!owner.claimId) {
        return undefined;
      }
      const release = await retireUnsentDelivery(
        {
          id: owner.queueId,
          producerClaimId: owner.claimId,
          stateDir: owner.stateDir,
        },
        context,
        terminalOutcome,
      );
      // Cleanup is returned only after the exact unsent claim has been retired.
      if (release) {
        custody = "released";
      }
      return release;
    },
    async ack(options?: Parameters<typeof ackDelivery>[2]): Promise<void> {
      if (params.commandProgress?.pending()) {
        throw new Error("Cannot acknowledge an undelivered command reply page");
      }
      owner.signal?.throwIfAborted();
      await ackDelivery(
        owner.queueId,
        owner.stateDir,
        {
          ...options,
          ...(owner.claimId !== undefined ? { expectedPlatformSendAttemptId: owner.claimId } : {}),
        },
        context,
      );
      custody = "released";
    },
    // Staged failure has left send custody; exact row equality now fences compaction.
    async finalizeFailure(entry: QueuedDelivery): Promise<boolean> {
      if (
        entry.id !== owner.queueId ||
        !(await finalizeDeliveryFailureSettlement(entry, owner.stateDir, context))
      ) {
        return false;
      }
      custody = "released";
      return true;
    },
    fail(
      record: QueuedDeliveryFailureRecorder,
      error: string,
      ambiguousTransportError?: true,
    ): Promise<void> {
      // Bookkeeping failed after commit, before the next dispatch. Leave the paid suffix with recovery.
      if (params.commandProgress?.observingCheckpoint()) {
        return Promise.resolve();
      }
      owner.signal?.throwIfAborted();
      // Internal transitions retain captured state; caller-supplied recorders keep their public arguments.
      let recorder = record;
      let ambiguous = ambiguousTransportError;
      const pageError = params.commandProgress?.failure();
      if (pageError && record === failDeliveryAfterPlatformSend) {
        if (isProvenDeliveryNotSentError(pageError)) {
          recorder = failDeliveryBeforePlatformSend;
        } else if (isAmbiguousDeliveryTransportError(pageError)) {
          ambiguous = true;
        }
      }
      const recordInState = [
        failDelivery,
        failDeliveryAfterPlatformSend,
        failDeliveryBeforePlatformSend,
      ].find((candidate) => candidate === recorder);
      return recordInState
        ? recordInState(owner.queueId, error, owner.stateDir, owner.claimId, context, ambiguous)
        : recorder(owner.queueId, error, owner.stateDir, owner.claimId);
    },
    async retire(): Promise<void> {
      owner.signal?.throwIfAborted();
      const spooled = await moveToFailed(
        owner.queueId,
        owner.stateDir,
        owner.claimId ?? null,
        context,
      );
      custody = "released";
      await releaseSpoolArtifacts(spooled, owner.stateDir);
    },
  };
  return owner;
}

export type QueuedDeliveryOwner = ReturnType<typeof createQueuedDeliveryOwner>;

export function findTerminalBatchRejection(errors: readonly unknown[]) {
  if (errors.length === 0 || !errors.every(isProvenDeliveryNotSentError)) {
    return undefined;
  }
  // A shared handoff rejection ends every unsent payload. Payload-specific
  // rejections must leave another payload's valid retry with recovery.
  return (
    errors.find((error) => error instanceof OutboundHandoffRejectedError) ??
    (errors.every((error) => resolveDeliveryNotSentRetryability(error) === false)
      ? findPlatformMessageRejectedError(errors[0])
      : undefined)
  );
}

export function isProvenBatchNotSent(
  error: unknown,
  outcomes: readonly OutboundPayloadDeliveryOutcome[],
): boolean {
  return (
    isProvenDeliveryNotSentError(error) &&
    outcomes.every((outcome) =>
      outcome.status === "failed"
        ? !outcome.sentBeforeError && isProvenDeliveryNotSentError(outcome.error)
        : outcome.status === "suppressed" && outcome.reason !== "adapter_returned_no_identity",
    )
  );
}

export async function rejectQueuedDelivery(
  owner: QueuedDeliveryOwner,
  rejection: PlatformMessageNotDispatchedError,
  params: {
    deliveryQueueStateContext?: DeliveryQueueStateContext;
    conversationDeliveryTarget?: ConversationDeliveryTarget;
  },
  terminals: DeliveryFailureSettlement["terminals"],
): Promise<boolean> {
  try {
    owner.signal?.throwIfAborted();
    const pending = await loadPendingDelivery(
      owner.queueId,
      owner.stateDir,
      params.deliveryQueueStateContext,
    );
    if (!pending || !owner.claimId) {
      return false;
    }
    let entry: QueuedDelivery | undefined;
    try {
      entry = await stageDeliveryFailureSettlement(
        pending,
        {
          outcome: "failed",
          error: rejection.message,
          rejectionError: rejection.message,
          terminals,
        },
        owner.stateDir,
        owner.claimId,
        params.deliveryQueueStateContext,
      );
    } catch (error) {
      // A staging failure may leave only the unsent claim. Its owner can retain
      // a failed receipt without bypassing send evidence or completion recovery.
      const release = await owner.retireUnsent("failed");
      if (!release) {
        throw error;
      }
      await release();
      return true;
    }
    if (!entry) {
      return false;
    }
    // The exact claim is now durably unsendable. Recovery resumes only this
    // idempotent completion projection if projection or terminal cleanup fails.
    if (entry.deliveryCompletion) {
      await settleDurableDelivery(
        entry.deliveryCompletion,
        { rejectionError: rejection.message },
        owner.stateDir,
        params.deliveryQueueStateContext,
        params.conversationDeliveryTarget,
      );
    }
    const spoolPaths = collectEntrySpoolPaths(
      preparedOutboundPayloads(entry.preparedBatch),
      owner.stateDir,
    );
    if (!(await owner.finalizeFailure(entry))) {
      return false;
    }
    await releaseSpoolArtifacts(spoolPaths, owner.stateDir);
  } catch (error) {
    log.warn(
      `failed to finalize permanently rejected delivery ${owner.queueId}: ${formatErrorMessage(error)}`,
    );
  }
  return owner.custody === "released";
}

export async function persistQueuedPreSendState(
  params: {
    owner: QueuedDeliveryOwner;
    queuePolicy: OutboundDeliveryQueuePolicy;
    route: PlatformSendRoute;
    retainSpoolArtifacts?: boolean;
  },
  context?: DeliveryQueueStateContext,
): Promise<QueuedPreSendState> {
  const { owner } = params;
  owner.signal?.throwIfAborted();
  try {
    await markDeliveryPlatformSendAttemptStarted(
      owner.queueId,
      owner.stateDir,
      { replyToId: params.route.replyToId ?? null },
      owner.claimId || undefined,
      context,
    );
    return "marked";
  } catch (markErr: unknown) {
    if (params.queuePolicy === "required") {
      throw markErr;
    }
    log.warn(
      `failed to mark queued delivery ${owner.queueId} as platform-send-attempt-started; removing replay intent before best-effort send: ${formatErrorMessage(markErr)}`,
    );
    // Remove only the exact owner before crossing the platform boundary. A lost
    // claim or failed ack aborts the send instead of erasing a replacement owner.
    await owner.ack(params.retainSpoolArtifacts ? { retainSpoolArtifacts: true } : undefined);
    return "acked";
  }
}

export async function persistQueuedPostSendState(
  params: {
    owner: QueuedDeliveryOwner;
    queuePolicy: OutboundDeliveryQueuePolicy;
    preserveBatch?: boolean;
    commandPages?: boolean;
    retainSpoolArtifacts?: boolean;
    onPostSendMarkerError?: (error: unknown) => void;
  },
  context?: DeliveryQueueStateContext,
): Promise<QueuedPostSendState> {
  const { owner } = params;
  // The page checkpoint owns the receipt. A whole-batch unknown marker would strand its suffix.
  if (params.commandPages) {
    return "marked";
  }
  owner.signal?.throwIfAborted();
  try {
    await markDeliveryPlatformOutcomeUnknown(owner.queueId, owner.stateDir, owner.claimId, context);
    return "marked";
  } catch (markErr: unknown) {
    if (params.preserveBatch) {
      // A bounded batch may still contain identityless later payloads. Its
      // intermediate state must never become a premature success receipt.
      await owner.fail(
        failDeliveryAfterPlatformSend,
        `post-send state persistence failed: ${formatErrorMessage(markErr)}`,
      );
      return "failed";
    }
    params.onPostSendMarkerError?.(markErr);
    log.warn(
      `failed to mark queued delivery ${owner.queueId} as platform-outcome-unknown; falling back to direct ack (${params.queuePolicy}): ${formatErrorMessage(markErr)}`,
    );
    try {
      // The platform already returned a result. If state marking is unavailable,
      // deleting the intent is safer than leaving it replayable.
      await owner.ack(params.retainSpoolArtifacts ? { retainSpoolArtifacts: true } : undefined);
      return "acked";
    } catch (ackErr: unknown) {
      const error = `post-send state persistence failed: marker=${formatErrorMessage(markErr)}; ack=${formatErrorMessage(ackErr)}`;
      // Keep the evidence in the same canonical row if both primary state
      // transitions fail; a generic failure update would make it replayable.
      await owner.fail(failDeliveryAfterPlatformSend, error);
      return "failed";
    }
  }
}

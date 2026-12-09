/** Channel notifications share outbound's durable send and conversation-write owner. */
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import { createMessageReceiptFromOutboundResults } from "../channels/message/receipt.js";
import { createChannelReplyTransform } from "../channels/message/reply-transform.js";
import {
  durableMessageBatchMayHaveReachedRecipient,
  sendDurableMessageBatchCore,
} from "../channels/message/runtime.js";
import { getLoadedChannelPluginForRead } from "../channels/plugins/registry-loaded.js";
import { normalizeAnyChannelId } from "../channels/registry-normalize.js";
import type { CliDeps } from "../cli/deps.types.js";
import { createOutboundSendDeps } from "../cli/outbound-send-deps.js";
import type { OpenClawConfig } from "../config/types.js";
import type { TtsAutoMode } from "../config/types.tts.js";
import { hasCompleteDeliveryBatchEvidence } from "../infra/outbound/delivery-completion.js";
import { outboundDeliveryQueueName } from "../infra/outbound/delivery-queue-namespaces.js";
import { resolveAgentOutboundIdentity } from "../infra/outbound/identity.js";
import type { OutboundSessionRoute } from "../infra/outbound/outbound-session.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import {
  buildDirectCronDeliveryIdempotencyKey,
  readDirectCronDeliveryReceipt,
  logCronDeliveryWarn,
  maybeApplyTtsToCronPayloads,
  retryTransientDirectCronDelivery,
  waitForCompletedDirectCronDelivery,
} from "./isolated-agent/delivery-dispatch-policy.js";
import {
  appendCronRunInspectionLink,
  normalizeDirectCronDeliveryPayloads,
} from "./isolated-agent/delivery-payload-normalization.js";
import { createCronExecutionId, DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "./run-id.js";
import type { CronDeliveryTrace, CronJob } from "./types.js";
export { resolveCronDeliveryPlan } from "./delivery-plan.js";

type CronAnnounceTarget = {
  channel: string;
  to: string;
  threadId?: string | number;
  accountId?: string;
  sessionKey?: string;
};

type CronAnnounceResult =
  | { status: "sent"; payloads: ReplyPayload[] }
  | { status: "suppressed"; reason: string; skipReason?: NormalizeReplySkipReason };

/** Sends the configured notification through the outbound conversation owner. */
export async function sendCronAnnouncePayloadStrict(params: {
  deps: CliDeps;
  cfg: OpenClawConfig;
  agentId: string;
  jobId: string;
  target: CronAnnounceTarget;
  payload: ReplyPayload | ReplyPayload[];
  /** The isolated finalizer already selected the visible reply lanes. */
  admittedReasoning?: true;
  abortSignal: AbortSignal;
  bestEffort?: boolean;
  tts?: { auto?: TtsAutoMode };
  inspectionUrl?: string;
  sessionGeneration?: ChatRef;
  transcriptRoute?: OutboundSessionRoute;
  onTranscriptDiagnostic?: (message: string) => void;
  completion?: {
    job: CronJob;
    runStartedAt: number;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
  };
  onDeliveryAttempt?: (reachedRecipient: boolean) => void;
  onDeliveryReceipt?: (receipt: NonNullable<CronDeliveryTrace["receipts"]>[number]) => void;
}): Promise<CronAnnounceResult> {
  const delivery = params.target;
  params.abortSignal.throwIfAborted();
  const channelId = normalizeAnyChannelId(delivery.channel) ?? delivery.channel;
  const transform = createChannelReplyTransform({
    cfg: params.cfg,
    accountId: delivery.accountId,
    messaging: getLoadedChannelPluginForRead(channelId)?.messaging,
  });
  const normalized = normalizeDirectCronDeliveryPayloads({
    deliveryPayloads: Array.isArray(params.payload) ? params.payload : [params.payload],
    channelTransform: transform ? { apply: transform } : undefined,
  });
  if (normalized.kind === "suppress") {
    return { status: "suppressed", reason: normalized.reason, skipReason: normalized.reason };
  }
  const fence = params.completion?.deliveryAttemptFence;
  const cronRunReceiptId = fence?.standingGrantAuthority?.handle.receiptId;
  let recipientReached = false;
  const completedResult = (
    receipt: Awaited<ReturnType<typeof readDirectCronDeliveryReceipt>>,
  ): CronAnnounceResult => {
    fence?.assertCurrent();
    if (!recipientReached) {
      recipientReached = true;
      params.onDeliveryAttempt?.(true);
    }
    return cronRunReceiptId !== undefined && receipt.cronRunReceiptId === cronRunReceiptId
      ? { status: "sent", payloads: [] }
      : { status: "suppressed", reason: "adapter_returned_no_identity" };
  };
  const id = params.completion
    ? buildDirectCronDeliveryIdempotencyKey({
        jobId: params.jobId,
        runStartedAt: params.completion.runStartedAt,
        delivery,
      })
    : undefined;
  const queueName = outboundDeliveryQueueName({ sessionGeneration: params.sessionGeneration });
  if (id) {
    try {
      const receipt = await readDirectCronDeliveryReceipt(id, queueName);
      if (receipt.status === "completed") {
        return completedResult(receipt);
      }
    } catch (error) {
      if (!params.bestEffort) {
        throw error;
      }
      await logCronDeliveryWarn(
        `[cron:${params.jobId}] delivery receipt unavailable; continuing best-effort notification`,
      );
    }
  }
  const prepared = params.tts
    ? await maybeApplyTtsToCronPayloads({
        cfg: params.cfg,
        payloads: normalized.payload,
        delivery,
        agentId: params.agentId,
        ttsAuto: params.tts.auto,
      })
    : normalized.payload;
  const payloads = appendCronRunInspectionLink(
    prepared.filter((payload) => hasReplyPayloadContent(payload, { trimText: true })),
    params.inspectionUrl,
    channelId,
  );
  if (payloads.length === 0) {
    return { status: "suppressed", reason: "empty_after_tts" };
  }
  const session = buildOutboundSessionContext({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: params.target.sessionKey,
  });
  const identity = resolveAgentOutboundIdentity(params.cfg, params.agentId);
  return await retryTransientDirectCronDelivery({
    jobId: params.jobId,
    signal: params.abortSignal,
    shouldRetryError: () => !recipientReached,
    run: async () => {
      const deliveredPayloads: ReplyPayload[] = [];
      await fence?.beforeAttempt();
      params.abortSignal.throwIfAborted();
      fence?.assertCurrent();
      const result = await sendDurableMessageBatchCore(
        {
          cfg: params.cfg,
          channel: delivery.channel,
          to: delivery.to,
          accountId: delivery.accountId,
          threadId: delivery.threadId,
          payloads,
          session,
          transcriptRoute: params.transcriptRoute,
          onTranscriptDiagnostic: params.onTranscriptDiagnostic,
          // Completion rows name the run that produced them; alerts have no run result.
          ...(params.completion
            ? {
                transcriptProvenance: {
                  kind: "cron" as const,
                  jobId: params.jobId,
                  runId: createCronExecutionId(params.jobId, params.completion.runStartedAt),
                },
              }
            : {}),
          assertTranscriptCurrent: fence?.assertCurrent,
          identity,
          bestEffort: params.bestEffort === true,
          durability: params.bestEffort === true ? "best_effort" : "required",
          ...(id
            ? {
                deliveryIntentId: id,
                reusePendingDeliveryIntent: true,
                completionRetention: DIRECT_CRON_DELIVERY_COMPLETION_RETENTION,
              }
            : {}),
          deps: createOutboundSendDeps(params.deps),
          signal: params.abortSignal,
          assertDirectAdapterHandoff: fence?.assertCurrent,
          onDeliveredPayload: ({ hookContent, ...payload }) =>
            deliveredPayloads.push({ ...payload, spokenText: hookContent }),
          onDeliveryResult: (deliveryResult) => {
            if (params.onDeliveryReceipt) {
              const receipt = createMessageReceiptFromOutboundResults({
                results: [deliveryResult],
              });
              for (const part of receipt.parts) {
                params.onDeliveryReceipt({
                  channel: part.raw?.channel ?? deliveryResult.channel,
                  to: part.raw?.target?.id ?? deliveryResult.target?.id ?? delivery.to,
                  accountId: delivery.accountId,
                  threadId: part.threadId ?? delivery.threadId,
                  messageId: part.platformMessageId,
                });
              }
            }
            if (!recipientReached) {
              recipientReached = true;
              params.onDeliveryAttempt?.(true);
            }
          },
        },
        undefined,
        undefined,
        params.sessionGeneration,
        params.admittedReasoning,
        cronRunReceiptId,
      );
      if (!recipientReached) {
        recipientReached = durableMessageBatchMayHaveReachedRecipient(result);
        params.onDeliveryAttempt?.(recipientReached);
      }
      if (result.status === "failed" && id) {
        const receipt = await waitForCompletedDirectCronDelivery({
          id,
          queueName,
          signal: params.abortSignal,
        });
        if (receipt) {
          return completedResult(receipt);
        }
      }
      if (result.status === "failed" || result.status === "partial_failed") {
        throw result.error;
      }
      const completeBatch =
        result.status === "sent" &&
        hasCompleteDeliveryBatchEvidence({
          results: result.results,
          payloadCount: payloads.length,
          payloadOutcomes: (result.payloadOutcomes ?? []).filter(
            (outcome) => outcome.status === "sent",
          ),
        });
      if (
        id &&
        !completeBatch &&
        (result.status === "sent" ||
          result.reason === "no_visible_result" ||
          result.reason === "adapter_returned_no_identity")
      ) {
        const receipt = await readDirectCronDeliveryReceipt(id, queueName);
        if (receipt.status === "completed") {
          const completed = completedResult(receipt);
          if (completed.status === "sent" || result.status === "suppressed") {
            return completed;
          }
        }
      }
      if (result.status === "sent" && !completeBatch) {
        throw new Error("The full automation result could not be confirmed as delivered.");
      }
      return result.status === "sent"
        ? { status: "sent" as const, payloads: deliveredPayloads }
        : {
            status: "suppressed" as const,
            reason: recipientReached ? "adapter_returned_no_identity" : result.reason,
          };
    },
  });
}

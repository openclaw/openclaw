import { copyReplyPayloadMetadata, type ReplyPayload } from "../auto-reply/reply-payload.js";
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
import { formatErrorMessage } from "../infra/errors.js";
import { outboundDeliveryQueueName } from "../infra/outbound/delivery-queue-namespaces.js";
import { resolveAgentOutboundIdentity } from "../infra/outbound/identity.js";
import type { OutboundSessionRoute } from "../infra/outbound/outbound-session.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import {
  buildDirectCronDeliveryIdempotencyKey,
  DIRECT_CRON_DELIVERY_COMPLETION_RETENTION,
  isCompletedDirectCronDelivery,
  logCronDeliveryWarn,
  maybeApplyTtsToCronPayloads,
  retryTransientDirectCronDelivery,
  waitForCompletedDirectCronDelivery,
} from "./isolated-agent/delivery-dispatch-policy.js";
import {
  appendCronRunInspectionLink,
  normalizeDirectCronDeliveryPayloads,
} from "./isolated-agent/delivery-payload-normalization.js";
import { createCronRunDiagnosticsFromError } from "./run-diagnostics.js";
import { createCronExecutionId } from "./run-id.js";
import type {
  CronRunDiagnostics,
  CronDeliveryTrace,
  CronJob,
  CronWebhookDeliveryOutcome,
} from "./types.js";
export { resolveCronDeliveryPlan } from "./delivery-plan.js";

type CronAnnounceTarget = {
  channel: string;
  to: string;
  threadId?: string | number;
  accountId?: string;
  sessionKey?: string;
};

type CronAnnounceResult =
  | { status: "sent"; payloads: ReplyPayload[]; diagnostics?: CronRunDiagnostics }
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
  dropReplyMedia?: true;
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
  onDeliveryState?: (status: CronWebhookDeliveryOutcome["status"]) => void;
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
  const sourcePayloads = Array.isArray(params.payload) ? params.payload : [params.payload];
  const normalized = normalizeDirectCronDeliveryPayloads({
    deliveryPayloads: params.dropReplyMedia
      ? sourcePayloads.map((source) => {
          const {
            mediaUrl: _url,
            mediaUrls: _urls,
            attachments: _attachments,
            ...payload
          } = source;
          return copyReplyPayloadMetadata(source, payload);
        })
      : sourcePayloads,
    channelTransform: transform ? { apply: transform } : undefined,
  });
  if (normalized.kind === "suppress") {
    return { status: "suppressed", reason: normalized.reason, skipReason: normalized.reason };
  }
  const fence = params.completion?.deliveryAttemptFence;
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
      if (await isCompletedDirectCronDelivery(id, queueName)) {
        fence?.assertCurrent();
        params.onDeliveryState?.("delivered");
        // Completed receipts retain no payload projection; never reconstruct one from new input.
        return { status: "sent", payloads: [] };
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
  let recipientReached = false;
  const reachRecipient = () => {
    if (!recipientReached) {
      recipientReached = true;
      params.onDeliveryState?.("unknown");
    }
  };
  return await retryTransientDirectCronDelivery({
    jobId: params.jobId,
    signal: params.abortSignal,
    shouldRetryError: () => !recipientReached,
    run: async () => {
      const deliveredPayloads: ReplyPayload[] = [];
      let confirmed = false;
      let diagnostics: CronRunDiagnostics | undefined;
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
          // Media paths still named in the text resolve against Gateway-managed media only.
          ...(params.dropReplyMedia ? { mediaAccess: { localRoots: [] } } : {}),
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
          onPlatformSendDispatch: async () => {
            if (!recipientReached) {
              params.onDeliveryState?.("unknown");
            }
          },
          onPayloadDeliveryOutcome: (outcome) => {
            if (outcome.status === "sent") {
              reachRecipient();
            }
          },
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
            reachRecipient();
          },
        },
        undefined,
        undefined,
        params.sessionGeneration,
        params.admittedReasoning,
        (batchConfirmed, bookkeepingError) => {
          if (bookkeepingError !== undefined) {
            diagnostics = createCronRunDiagnosticsFromError(
              "delivery",
              formatErrorMessage(bookkeepingError),
              { severity: "warn" },
            );
            return;
          }
          confirmed = batchConfirmed;
          if (confirmed) {
            params.onDeliveryState?.("delivered");
          }
        },
      );
      if (durableMessageBatchMayHaveReachedRecipient(result)) {
        reachRecipient();
      } else if (!recipientReached) {
        params.onDeliveryState?.("not-delivered");
      }
      if ((result.status === "failed" || result.status === "partial_failed") && confirmed) {
        return {
          status: "sent",
          payloads: deliveredPayloads,
          diagnostics: createCronRunDiagnosticsFromError(
            "delivery",
            formatErrorMessage(result.error),
            { severity: "warn" },
          ),
        };
      }
      if (
        result.status === "failed" &&
        id &&
        (await waitForCompletedDirectCronDelivery({
          id,
          queueName,
          signal: params.abortSignal,
        }))
      ) {
        fence?.assertCurrent();
        params.onDeliveryState?.("delivered");
        return { status: "sent" as const, payloads: deliveredPayloads };
      }
      if (result.status === "failed" || result.status === "partial_failed") {
        throw result.error;
      }
      if (result.status === "sent" && !confirmed) {
        throw new Error(
          "The full automation result could not be confirmed as delivered. Check the destination before running the automation again to avoid duplicate messages.",
        );
      }
      return result.status === "sent"
        ? {
            status: "sent" as const,
            payloads: deliveredPayloads,
            ...(diagnostics ? { diagnostics } : {}),
          }
        : {
            status: "suppressed" as const,
            reason: recipientReached ? "adapter_returned_no_identity" : result.reason,
          };
    },
  });
}

import { copyReplyPayloadMetadata, type ReplyPayload } from "../auto-reply/reply-payload.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import {
  createMessageReceiptFromOutboundResults,
  readMessageReceiptTeamId,
} from "../channels/message/receipt.js";
import { createChannelReplyTransform } from "../channels/message/reply-transform.js";
import {
  durableMessageBatchMayHaveReachedRecipient,
  sendDurableMessageBatchCore,
} from "../channels/message/runtime.js";
import type { MessageReceiptPart } from "../channels/message/types.js";
import { getLoadedChannelPluginForRead } from "../channels/plugins/registry-loaded.js";
import { normalizeAnyChannelId } from "../channels/registry-normalize.js";
import type { CliDeps } from "../cli/deps.types.js";
import { createOutboundSendDeps } from "../cli/outbound-send-deps.js";
import type { OpenClawConfig } from "../config/types.js";
import type { TtsAutoMode } from "../config/types.tts.js";
import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-sqlite.js";
import { isDeliveryRecoveryOwnedRetry } from "../infra/delivery-recovery.shared.js";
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
  readDirectCronDeliveryReceipt,
  logCronDeliveryWarn,
  maybeApplyTtsToCronPayloads,
  retryTransientDirectCronDelivery,
  waitForCompletedDirectCronDelivery,
} from "./isolated-agent/delivery-dispatch-policy.js";
import {
  appendCronRunInspectionLink,
  labelCronDeliveryPayloads,
  normalizeDirectCronDeliveryPayloads,
} from "./isolated-agent/delivery-payload-normalization.js";
import { createCronRunDiagnosticsFromError } from "./run-diagnostics.js";
import { createCronExecutionId, DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "./run-id.js";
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

function extractSlackQualifiedTeamId(target: string): string | undefined {
  const match = /^team:([^:]+):(?:user|channel):[^:]+$/i.exec(target.trim());
  if (!match?.[1]) {
    return undefined;
  }
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return /^T[A-Z0-9]+$/i.test(decoded) ? decoded.toUpperCase() : undefined;
  } catch {
    return undefined;
  }
}

function qualifySlackReceiptTarget(rawTo: string, teamId: string | undefined): string {
  const trimmed = rawTo.trim();
  const normalizedTeamId = teamId?.trim();
  if (
    !trimmed ||
    !normalizedTeamId ||
    /^team:/i.test(trimmed) ||
    !/^T[A-Z0-9]+$/i.test(normalizedTeamId)
  ) {
    return rawTo;
  }
  const lower = trimmed.toLowerCase();
  let kind: "channel" | "user" | undefined;
  let id = trimmed;
  if (lower.startsWith("channel:")) {
    kind = "channel";
    id = trimmed.slice("channel:".length).trim();
  } else if (lower.startsWith("user:")) {
    kind = "user";
    id = trimmed.slice("user:".length).trim();
  } else if (/^[CDG][A-Z0-9]+$/i.test(trimmed)) {
    kind = "channel";
  } else if (/^[BUW][A-Z0-9]+$/i.test(trimmed)) {
    kind = "user";
  }
  if (!kind) {
    return rawTo;
  }
  const idPattern = kind === "user" ? /^[BUW][A-Z0-9]+$/i : /^[CDG][A-Z0-9]+$/i;
  if (!idPattern.test(id)) {
    return rawTo;
  }
  return `team:${encodeURIComponent(normalizedTeamId)}:${kind}:${encodeURIComponent(id)}`;
}

function projectConfirmedCronReceiptTarget(params: {
  channel: string;
  part: MessageReceiptPart;
  targetId?: string;
  fallbackTo: string;
}): string {
  const rawTo =
    params.part.raw?.target?.id ??
    params.targetId ??
    params.part.raw?.channelId ??
    params.fallbackTo;
  if ((normalizeAnyChannelId(params.channel) ?? params.channel) !== "slack") {
    return rawTo;
  }
  const teamId =
    readMessageReceiptTeamId(params.part) ?? extractSlackQualifiedTeamId(params.fallbackTo);
  return qualifySlackReceiptTarget(rawTo, teamId);
}

export async function sendCronAnnouncePayloadStrict(params: {
  deps: CliDeps;
  cfg: OpenClawConfig;
  agentId: string;
  jobId: string;
  target: CronAnnounceTarget;
  payload: ReplyPayload | ReplyPayload[];
  admittedReasoning?: true;
  dropReplyMedia?: true;
  abortSignal: AbortSignal;
  bestEffort?: boolean;
  jobName?: string;
  tts?: { auto?: TtsAutoMode };
  inspectionUrl?: string;
  sessionGeneration?: ChatRef;
  transcriptRoute?: OutboundSessionRoute;
  displayOnly?: true;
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
  const context = fence?.standingGrantAuthority?.context;
  const queueContext = context
    ? {
        stateDir: context.environment.OPENCLAW_STATE_DIR,
        workerContext: context,
        supervisorMode: context.environment.OPENCLAW_SUPERVISOR_MODE,
      }
    : captureDeliveryQueueStateContext();
  const handle = fence?.standingGrantAuthority?.handle;
  const cronRunReceipt = handle
    ? {
        receiptId: handle.receiptId,
        storeKey: handle.storeKey,
        jobId: handle.jobId,
        startedAtMs: handle.startedAtMs,
        configRevision: handle.configRevision,
        scheduleActivatedAtMs: params.completion?.job.state.scheduleActivatedAtMs ?? null,
      }
    : undefined;
  let recipientReached = false;
  let recoveryPending = false;
  const reachRecipient = () => {
    if (!recipientReached) {
      recipientReached = true;
      params.onDeliveryState?.("unknown");
    }
  };
  const completedResult = (
    receipt: Awaited<ReturnType<typeof readDirectCronDeliveryReceipt>>,
  ): CronAnnounceResult => {
    reachRecipient();
    if (
      cronRunReceipt !== undefined &&
      receipt.cronRunReceipt?.receiptId === cronRunReceipt.receiptId &&
      receipt.cronRunReceipt.storeKey === cronRunReceipt.storeKey &&
      receipt.cronRunReceipt.jobId === cronRunReceipt.jobId &&
      receipt.cronRunReceipt.startedAtMs === cronRunReceipt.startedAtMs &&
      receipt.cronRunReceipt.configRevision === cronRunReceipt.configRevision
    ) {
      params.onDeliveryState?.("delivered");
      return { status: "sent", payloads: [] };
    }
    return { status: "suppressed", reason: "adapter_returned_no_identity" };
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
      const receipt = await readDirectCronDeliveryReceipt(id, queueName, queueContext);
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
    labelCronDeliveryPayloads(
      prepared.filter((payload) => hasReplyPayloadContent(payload, { trimText: true })),
      { id: params.jobId, name: params.jobName },
      params.cfg,
    ),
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
    shouldRetryError: () => !recipientReached && !recoveryPending,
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
          transcriptDisplayOnly: params.displayOnly,
          onTranscriptDiagnostic: params.onTranscriptDiagnostic,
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
                const channel = part.raw?.channel ?? deliveryResult.channel;
                params.onDeliveryReceipt({
                  channel,
                  to: projectConfirmedCronReceiptTarget({
                    channel,
                    part,
                    targetId: deliveryResult.target?.id,
                    fallbackTo: delivery.to,
                  }),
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
        queueContext,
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
        cronRunReceipt,
      );
      if (durableMessageBatchMayHaveReachedRecipient(result)) {
        reachRecipient();
      } else if (!recipientReached) {
        recoveryPending =
          !id && result.status === "failed" && isDeliveryRecoveryOwnedRetry(result.error);
        params.onDeliveryState?.(recoveryPending ? "unknown" : "not-delivered");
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
      if (result.status === "failed" && id) {
        const receipt = await waitForCompletedDirectCronDelivery({
          id,
          queueName,
          context: queueContext,
          signal: params.abortSignal,
        });
        if (receipt) {
          return completedResult(receipt);
        }
      }
      if (result.status === "failed" || result.status === "partial_failed") {
        throw result.error;
      }
      if (result.status === "sent") {
        if (!confirmed) {
          throw new Error(
            "The full automation result could not be confirmed as delivered. Check the destination before running the automation again to avoid duplicate messages.",
          );
        }
        return {
          status: "sent",
          payloads: deliveredPayloads,
          ...(diagnostics ? { diagnostics } : {}),
        };
      }
      if (
        id &&
        (result.reason === "no_visible_result" || result.reason === "adapter_returned_no_identity")
      ) {
        const receipt = await readDirectCronDeliveryReceipt(id, queueName, queueContext);
        if (receipt.status === "completed") {
          return completedResult(receipt);
        }
      }
      return {
        status: "suppressed",
        reason: recipientReached ? "adapter_returned_no_identity" : result.reason,
      };
    },
  });
}

import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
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
import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-sqlite.js";
import { formatErrorMessage } from "../infra/errors.js";
import { outboundDeliveryQueueName } from "../infra/outbound/delivery-queue-namespaces.js";
import { resolveAgentOutboundIdentity } from "../infra/outbound/identity.js";
import type { OutboundSessionRoute } from "../infra/outbound/outbound-session.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import { resolveLocalMediaPath } from "../media/local-media-path.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import { normalizeSpeechText } from "../tts/speech-text.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import {
  buildDirectCronDeliveryIdempotencyKey,
  dropRepeatedOrSilentSpeech,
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
  onTranscriptDiagnostic?: (message: string) => void;
  completion?: {
    job: CronJob;
    runStartedAt: number;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
  };
  arrived?: Record<"items" | "files" | "words", Set<string>>;
  extraId?: string;
  omissionWarning?: string;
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
  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const fileKeys = ({ mediaUrls = [] }: ReplyPayload) =>
    mediaUrls.map((url) => resolveLocalMediaPath(url, workspaceDir) ?? url);
  const files = new Set(params.extraId ? sourcePayloads.flatMap(fileKeys) : []);
  if (files.size > 0 && [...files].every((file) => params.arrived?.files.has(file))) {
    return { status: "suppressed", reason: "already_sent" };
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
  const retention = DIRECT_CRON_DELIVERY_COMPLETION_RETENTION;
  const idPrefix = params.extraId ? `${retention.idPrefix}after-answer:` : retention.idPrefix;
  const id = params.completion
    ? buildDirectCronDeliveryIdempotencyKey({
        jobId: params.jobId,
        runStartedAt: params.completion.runStartedAt,
        delivery,
      }).replace(retention.idPrefix, idPrefix) + (params.extraId ? `:${params.extraId}` : "")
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
  const synthesized = params.tts
    ? await maybeApplyTtsToCronPayloads({
        cfg: params.cfg,
        payloads: normalized.payload,
        delivery,
        agentId: params.agentId,
        ttsAuto: params.tts.auto,
        signal: params.abortSignal,
        spokenTexts: params.arrived?.words,
      })
    : normalized.payload;
  const prepared = dropRepeatedOrSilentSpeech(normalized.payload, synthesized);
  const payloads = appendCronRunInspectionLink(
    labelCronDeliveryPayloads(
      prepared.filter((payload) => hasReplyPayloadContent(payload, { trimText: true })),
      { id: params.jobId, name: params.jobName },
      params.extraId ? undefined : params.cfg,
    ),
    params.inspectionUrl,
    channelId,
  );
  if (payloads.length === 0) {
    const repeated = synthesized.some(({ spokenText }) => spokenText);
    return { status: "suppressed", reason: repeated ? "already_sent" : "empty_after_tts" };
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
      let planned = 0;
      let confirmed = false;
      let diagnostics: CronRunDiagnostics | undefined;
      await fence?.beforeAttempt(params.omissionWarning);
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
                completionRetention: { ...retention, idPrefix },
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
          onPayload: (payload) => {
            planned += payload.mediaUrls.length;
            fileKeys(payload).forEach((file) => files.add(file));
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
        params.onDeliveryState?.("not-delivered");
      }
      const media = deliveredPayloads.flatMap(({ mediaUrls = [] }) => mediaUrls).length;
      const parts = "receipt" in result ? result.receipt.parts : [];
      const mediaParts = parts.filter(({ kind }) => /^(media|voice|unknown)$/u.test(kind)).length;
      if (confirmed && media > 0 && Math.min(media, mediaParts) >= planned) {
        params.arrived?.items.add(params.extraId ?? "");
        files.forEach((file) => params.arrived?.files.add(file));
        payloads.forEach((sent) =>
          params.arrived?.words.add(normalizeSpeechText(sent.spokenText ?? "")),
        );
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
        if (params.extraId && !recipientReached) {
          const { status } = await readDirectCronDeliveryReceipt(id, queueName, queueContext);
          if (status !== "pending") {
            return { status: "suppressed", reason: "not_sent" };
          }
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

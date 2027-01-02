import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { computeBackoffSchedule } from "../../packages/retry/src/index.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import {
  durableMessageBatchMayHaveReachedRecipient,
  sendDurableMessageBatchCore,
} from "../channels/message/runtime.js";
import type { CliDeps } from "../cli/deps.types.js";
import { createOutboundSendDeps } from "../cli/outbound-send-deps.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveDeliveryQueueMediaDir } from "../config/paths.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { resolveSessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.transcript-target.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { appendPreparedTranscriptEvent } from "../config/sessions/session-transcript-event.js";
import { sessionMatchesExpectedTranscriptTurn } from "../config/sessions/session-transcript-turn-state.js";
import { acquireTranscriptLease } from "../config/sessions/transcript-lease.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveStateDir } from "../config/state-dir.js";
import {
  inspectDeliveryQueueReceipt,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-sqlite.js";
import type { DeliveryQueueCompletionRetention } from "../infra/delivery-queue-sqlite.types.js";
import { outboundDeliveryQueueName } from "../infra/outbound/delivery-queue-namespaces.js";
import { findDeliveryIntentOwner } from "../infra/outbound/delivery-queue-storage.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import {
  deferSessionDelivery,
  markSessionDeliveryAttemptStarted,
  markSessionDeliverySettlement,
  mergeSessionDeliveryPreparedMediaBlocks,
} from "../infra/session-delivery-queue-storage.js";
import {
  SessionDeliveryDeadLetteredError,
  SessionDeliveryDeferredError,
  SessionDeliverySafeRetryError,
  type QueuedSessionDelivery,
} from "../infra/session-delivery-queue.records.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { canShareVideoUrl } from "../media-generation/video-url.js";
import { getMediaDir } from "../media/store.js";
import { findMediaSizeLimitError } from "../media/web-media.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import { isSessionControllerWorkActive } from "../sessions/session-controller.lifecycle.js";
import { readAssistantDisplayContent } from "../shared/assistant-display-content.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { ManagedMediaTooLargeError } from "./managed-image-attachments.errors.js";
import {
  attachManagedOutgoingMediaToMessage,
  createManagedOutgoingMediaBlocks,
} from "./managed-image-attachments.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const log = createSubsystemLogger("gateway/restart-sentinel");
const AGENT_DELIVERY_OWNERSHIP_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

function agentDeliveryOwnershipRetryDelayMs(enqueuedAt: number): number {
  const minutesQueued = Math.floor(Math.max(0, Date.now() - enqueuedAt) / 60_000);
  return computeBackoffSchedule(AGENT_DELIVERY_OWNERSHIP_RETRY_MS, minutesQueued + 1);
}

const GENERATED_MEDIA_DELIVERY_COMPLETION_RETENTION = {
  idPrefix: "generated-media-delivery:v1:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const satisfies DeliveryQueueCompletionRetention;

type QueuedAgentTurnSessionDelivery = Extract<QueuedSessionDelivery, { kind: "agentTurn" }>;

async function deadLetterSessionDelivery(
  entry: QueuedAgentTurnSessionDelivery,
  reason: string,
  queueContext: OpenClawStateWorkerContext,
): Promise<never> {
  await markSessionDeliverySettlement(entry, "moved-to-failed", queueContext);
  log.warn("queued session delivery requires durable dead-letter settlement", {
    queueId: entry.id,
  });
  throw new SessionDeliveryDeadLetteredError(reason);
}

function resolveQueuedAgentRunId(entry: QueuedAgentTurnSessionDelivery) {
  const base = entry.idempotencyKey ?? entry.messageId;
  return entry.agentRunAttempt ? `${base}:attempt:${entry.agentRunAttempt}` : base;
}

function buildLargeVideoLinkBlocks(
  mediaUrl: string,
  attachment: { type?: string; name?: string } | undefined,
  error: unknown,
): Array<Record<string, unknown>> {
  if (
    attachment?.type !== "video" ||
    !(error instanceof ManagedMediaTooLargeError) ||
    (error.kind !== undefined && error.kind !== "video") ||
    !canShareVideoUrl(mediaUrl)
  ) {
    throw error;
  }
  const destination = new URL(mediaUrl).href.replace(/&(?=#?\w+;)|\\/gu, "\\$&");
  return [
    {
      type: "text",
      text: `[Open video](<${destination}>)`,
      publicAttachmentName: attachment.name ?? "Video",
    },
  ];
}

async function persistQueuedGeneratedMedia(params: {
  entry: QueuedAgentTurnSessionDelivery;
  mediaUrls: string[];
  canonicalKey: string;
  agentId: string;
  storePath: string;
  sessionEntry?: SessionEntry;
  queueContext: OpenClawStateWorkerContext;
}): Promise<void> {
  const { entry } = params;
  const sessionId = params.sessionEntry?.sessionId?.trim();
  if (!sessionId) {
    throw new Error("queued internal generated-media delivery has no owning session");
  }
  const stateDir = params.queueContext.environment.OPENCLAW_STATE_DIR;
  const preparedMediaBlocks = { ...entry.preparedMediaBlocks };
  const content: Array<Record<string, unknown>> = [];
  for (const mediaUrl of params.mediaUrls) {
    let blocks = preparedMediaBlocks[mediaUrl];
    if (!blocks) {
      const attachment = entry.expectedMediaAttachments?.[mediaUrl];
      blocks = await createManagedOutgoingMediaBlocks({
        sessionKey: params.canonicalKey,
        agentId: params.agentId,
        items: [
          {
            url: mediaUrl,
            ...(attachment?.name ? { filename: attachment.name } : {}),
            ...(attachment?.mimeType ? { mimeType: attachment.mimeType } : {}),
            trustedLocal: true,
            ...(attachment?.durationMs !== undefined ? { durationMs: attachment.durationMs } : {}),
            ...(attachment?.width !== undefined ? { width: attachment.width } : {}),
            ...(attachment?.height !== undefined ? { height: attachment.height } : {}),
          },
        ],
        stateDir,
        localRoots: [
          getMediaDir(),
          ...(entry.reviewedTaskId ? [resolveDeliveryQueueMediaDir(stateDir)] : []),
        ],
      }).catch((error: unknown) => buildLargeVideoLinkBlocks(mediaUrl, attachment, error));
      if (
        !blocks.some(
          (block) =>
            block.type === "image" ||
            block.type === "audio" ||
            block.type === "video" ||
            block.type === "attachment" ||
            block.type === "text",
        )
      ) {
        throw new Error("queued internal generated media could not be prepared");
      }
      blocks = await mergeSessionDeliveryPreparedMediaBlocks(
        entry.id,
        mediaUrl,
        blocks,
        params.queueContext,
      );
      params.queueContext.admission.assertCurrent();
      preparedMediaBlocks[mediaUrl] = blocks;
    }
    content.push(...blocks);
  }
  const binding = entry.requesterBinding;
  params.queueContext.admission.assertCurrent();
  const appended = await appendAssistantMessageToSessionTranscript({
    agentId: params.agentId,
    sessionKey: params.canonicalKey,
    storePath: params.storePath,
    expectedSessionId: sessionId,
    expectedLifecycleRevision: binding
      ? binding.lifecycleRevision
      : (params.sessionEntry?.cronRunContinuation?.lifecycleRevision ??
        params.sessionEntry?.lifecycleRevision ??
        null),
    content: [],
    displayContent: content,
    idempotencyKey: `${resolveQueuedAgentRunId(entry)}:generated-media-host-transcript`,
    updateMode: "inline",
    onMessageCommitted: (receipt, acceptCompletion) => {
      acceptCompletion(async () => {
        if (
          content.some((block) => block.type !== "text") &&
          !(await attachManagedOutgoingMediaToMessage({
            messageId: receipt.messageId,
            blocks: readAssistantDisplayContent(receipt.message),
            stateDir,
          }))
        ) {
          throw new Error("queued internal generated-media artifact attachment failed");
        }
      });
    },
  });
  if (!appended.ok) {
    if (appended.code === "session-rebound") {
      await deadLetterSessionDelivery(
        entry,
        "queued internal generated-media delivery lost its owning session",
        params.queueContext,
      );
    }
    throw new Error(
      `queued internal generated-media transcript persistence failed: ${appended.reason}`,
    );
  }
  params.queueContext.admission.assertCurrent();
}

export async function deliverQueuedGeneratedMediaCompletion(params: {
  canonicalKey: string;
  agentId: string;
  storePath: string;
  entry: QueuedSessionDelivery;
  deps: CliDeps;
  sessionEntry?: SessionEntry;
  queueContext: OpenClawStateWorkerContext;
  resolveGatewayContext?: GatewayContextResolver;
}): Promise<boolean> {
  if (params.entry.kind !== "agentTurn") {
    return false;
  }
  const entry = params.entry;
  const binding = entry.requesterBinding;
  const route = entry.route;
  if (!route || entry.inputProvenance?.kind !== "inter_session" || !entry.sourceReplyDeliveryMode) {
    if (binding) {
      return deadLetterSessionDelivery(
        entry,
        "bound media completion has no delivery route",
        params.queueContext,
      );
    }
    return false;
  }

  const mediaUrls = entry.expectedMediaUrls ?? [];
  params.queueContext.admission.assertCurrent();
  const resolveConfig = () =>
    params.resolveGatewayContext?.()?.getRuntimeConfig() ?? getRuntimeConfig();
  const assertRequesterAdmissionCurrent = () => {
    params.queueContext.admission.assertCurrent();
    if (!binding) {
      return;
    }
    const context = params.resolveGatewayContext?.();
    if (params.resolveGatewayContext && !context) {
      throw new SessionDeliveryDeferredError("media completion Gateway owner is unavailable");
    }
    const cfg = context?.getRuntimeConfig() ?? getRuntimeConfig();
    const configuredStorePath = resolveSessionStorePathCore(cfg.session?.store, {
      agentId: binding.agentId,
      env: params.queueContext.environment,
    });
    if (
      entry.sessionKey !== binding.sessionKey ||
      params.canonicalKey !== binding.sessionKey ||
      params.agentId !== binding.agentId ||
      path.resolve(params.storePath) !== path.resolve(binding.storePath) ||
      path.resolve(configuredStorePath) !== path.resolve(binding.storePath)
    ) {
      throw new SessionDeliveryDeadLetteredError("media completion requester store changed");
    }
  };
  const readRequester = async (): Promise<SessionEntry | undefined> => {
    if (!binding) {
      return (
        await loadGatewaySessionEntryReadOnlyInWorker({
          cfg: resolveConfig(),
          key: entry.sessionKey,
          env: params.queueContext.environment,
          assertActive: params.queueContext.admission.assertCurrent,
          excludeInternalEffects: true,
        })
      ).entry;
    }
    return await withSessionEntryReadOnlyInWorker(
      { ...binding, env: params.queueContext.environment, hydrateSkillPromptRefs: false },
      assertRequesterAdmissionCurrent,
      async (read) => {
        if (!read.ok) {
          throw read.error;
        }
        if (
          !sessionMatchesExpectedTranscriptTurn(read.value ? { entry: read.value } : undefined, {
            expectedSessionId: binding.sessionId,
            expectedLifecycleRevision: binding.lifecycleRevision,
          })
        ) {
          throw new SessionDeliveryDeadLetteredError("media completion requester session changed");
        }
        return read.value;
      },
    );
  };
  let sessionEntry: SessionEntry | undefined;
  try {
    sessionEntry = binding ? await readRequester() : params.sessionEntry;
  } catch (error) {
    if (error instanceof SessionDeliveryDeadLetteredError) {
      return await deadLetterSessionDelivery(entry, error.message, params.queueContext);
    }
    throw error;
  }
  if (entry.expectedSessionId && entry.expectedSessionId !== sessionEntry?.sessionId) {
    return await deadLetterSessionDelivery(
      entry,
      "queued generated-media delivery lost its owning session",
      params.queueContext,
    );
  }
  if (mediaUrls.length > 0) {
    if (route.channel === INTERNAL_MESSAGE_CHANNEL) {
      if (
        isSessionControllerWorkActive(
          params.storePath,
          [params.canonicalKey, sessionEntry?.sessionId],
          params.agentId,
        )
      ) {
        await deferSessionDelivery(
          entry.id,
          agentDeliveryOwnershipRetryDelayMs(entry.enqueuedAt),
          params.queueContext,
        );
        throw new SessionDeliveryDeferredError(
          "queued generated-media transcript write is waiting for the running turn",
        );
      }
      await markSessionDeliveryAttemptStarted(entry, params.queueContext);
      await persistQueuedGeneratedMedia({
        ...params,
        entry,
        mediaUrls,
        sessionEntry,
      });
    } else {
      assertRequesterAdmissionCurrent();
      const sessionGeneration: ChatRef | undefined = binding
        ? chatRef(binding)
        : sessionEntry?.sessionId?.trim()
          ? chatRef({
              agentId: params.agentId,
              storePath: params.storePath,
              sessionKey: params.canonicalKey,
            })
          : undefined;
      if (!sessionGeneration) {
        return await deadLetterSessionDelivery(
          entry,
          "queued generated-media delivery has no owning session",
          params.queueContext,
        );
      }
      const { agentId, canonicalKey, deps, queueContext } = params;
      const cfg = resolveConfig();
      const sendQueuedGeneratedMedia = async (): Promise<void> => {
        const deliveryIntentId = `${GENERATED_MEDIA_DELIVERY_COMPLETION_RETENTION.idPrefix}${entry.id}`;
        const deliveryQueueContext: DeliveryQueueStateContext = {
          stateDir: resolveStateDir(queueContext.environment),
          workerContext: queueContext,
        };
        const intent = await findDeliveryIntentOwner(
          deliveryIntentId,
          deliveryQueueContext.stateDir,
          deliveryQueueContext,
        );
        assertRequesterAdmissionCurrent();
        if (intent?.namespace === "preparing" && intent.status === "failed") {
          const transcript = await acquireTranscriptLease(
            sessionGeneration,
            {
              sessionId: expectDefined(
                binding?.sessionId ?? sessionEntry?.sessionId,
                "queued media requester",
              ),
              lifecycleRevision: binding
                ? binding.lifecycleRevision
                : (sessionEntry?.cronRunContinuation?.lifecycleRevision ??
                  sessionEntry?.lifecycleRevision ??
                  null),
            },
            { exact: "lifecycle", env: queueContext.environment },
          );
          try {
            const retained = await appendAssistantMessageToSessionTranscript({
              agentId,
              sessionKey: canonicalKey,
              storePath: params.storePath,
              idempotencyKey: `generated-media-retained:${entry.id}`,
              assertCurrent: () => {
                assertRequesterAdmissionCurrent();
                transcript.assertCurrent();
              },
              beforeMessageWrite: ({ message }) => ({ ...message, display: false }),
              content: [{ type: "text", text: SILENT_REPLY_TOKEN }],
              mediaUrls,
            });
            if (!retained.ok) {
              throw new Error("Failed generated-media preparation could not retain its files");
            }
          } finally {
            transcript.release();
          }
          return await deadLetterSessionDelivery(
            entry,
            "generated media preparation previously failed",
            queueContext,
          );
        }
        const inspectReceipt = () =>
          inspectDeliveryQueueReceipt(
            outboundDeliveryQueueName({ sessionGeneration }),
            deliveryIntentId,
            false,
            deliveryQueueContext,
          );
        const deferToOutboundOwner = async (): Promise<never> => {
          await deferSessionDelivery(
            entry.id,
            agentDeliveryOwnershipRetryDelayMs(entry.enqueuedAt),
            queueContext,
          );
          throw new SessionDeliveryDeferredError(
            "queued generated-media send is still owned by outbound delivery recovery",
          );
        };
        const deadLetterAmbiguous = async (facts: Record<string, unknown>): Promise<never> => {
          log.warn("queued generated-media send has ambiguous attachment side effects", {
            queueId: entry.id,
            ...facts,
          });
          return await deadLetterSessionDelivery(
            entry,
            "queued generated-media delivery dead-lettered after ambiguous side effects",
            queueContext,
          );
        };
        if (entry.deliveryStartedAt !== undefined) {
          const receipt = await inspectReceipt();
          if (receipt.status === "completed") {
            return;
          }
          if (receipt.status === "pending") {
            return await deferToOutboundOwner();
          }
          return await deadLetterAmbiguous({ receipt: receipt.status ?? "missing" });
        }
        await markSessionDeliveryAttemptStarted(entry, queueContext);
        const result = await sendDurableMessageBatchCore(
          {
            cfg,
            channel: route.channel,
            to: route.to,
            accountId: route.accountId,
            replyToId: route.replyToId,
            threadId: route.threadId,
            replyPayloadSendingHook: {
              kind: "final",
              channel: route.channel,
              sessionKey: canonicalKey,
              context: {
                channelId: route.channel,
                accountId: route.accountId,
                conversationId: route.to,
                sessionKey: canonicalKey,
              },
            },
            payloads: [{ mediaUrls }],
            session: buildOutboundSessionContext({
              cfg,
              agentId,
              sessionKey: canonicalKey,
              conversationType: route.chatType,
            }),
            durability: "required",
            deliveryIntentId,
            reusePendingDeliveryIntent: true,
            completionRetention: GENERATED_MEDIA_DELIVERY_COMPLETION_RETENTION,
            deps: createOutboundSendDeps(deps),
          },
          undefined,
          deliveryQueueContext,
          sessionGeneration,
        );
        queueContext.admission.assertCurrent();
        if (
          result.status === "sent" ||
          (result.status === "suppressed" &&
            (result.reason === "cancelled_by_reply_payload_sending_hook" ||
              result.reason === "empty_after_reply_payload_sending_hook"))
        ) {
          return;
        }
        const receipt = await inspectReceipt();
        if (receipt.status === "completed") {
          return;
        }
        if (receipt.status === "pending") {
          return await deferToOutboundOwner();
        }
        const sizeFailure =
          result.status === "failed" ? findMediaSizeLimitError(result.error) : undefined;
        if (sizeFailure && !durableMessageBatchMayHaveReachedRecipient(result)) {
          const transcript = await acquireTranscriptLease(
            sessionGeneration,
            binding ?? expectDefined(sessionEntry, "queued media requester"),
            { exact: "lifecycle", env: queueContext.environment },
          );
          try {
            const target = await resolveSessionTranscriptRuntimeTarget({
              ...sessionGeneration,
              sessionId: (binding ?? expectDefined(sessionEntry, "queued media requester"))
                .sessionId,
              env: queueContext.environment,
            });
            await appendPreparedTranscriptEvent(
              {
                ...target,
                env: queueContext.environment,
              },
              {
                type: "custom",
                id: `${entry.id}:generated-media-upload-failure`,
                customType: `openclaw.generated-media-upload-failure:${entry.id}`,
                appendMode: "side",
                timestamp: Date.now(),
                data: { reason: "too-large", maxBytes: sizeFailure.maxBytes },
              },
              () => {
                assertRequesterAdmissionCurrent();
                transcript.assertCurrent();
              },
            );
          } finally {
            transcript.release();
          }
          return await deadLetterSessionDelivery(
            entry,
            "generated media is too large to send to this chat",
            queueContext,
          );
        }
        if (receipt.status === "failed" || durableMessageBatchMayHaveReachedRecipient(result)) {
          return await deadLetterAmbiguous({ status: result.status, receipt: receipt.status });
        }
        throw new SessionDeliverySafeRetryError(
          "queued generated-media send did not reach the chat",
          {
            cause: result.status === "failed" ? result.error : undefined,
          },
        );
      };
      await sendQueuedGeneratedMedia();
    }
    return true;
  }
  return false;
}

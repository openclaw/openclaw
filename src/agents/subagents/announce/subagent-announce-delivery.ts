import { completionRequiresMessageToolDelivery } from "../../../auto-reply/reply/completion-delivery-policy.js";
import { getRuntimeConfig as getSubagentAnnounceRuntimeConfig } from "../../../config/config.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { scheduleSessionDelivery } from "../../../infra/session-delivery-queue-runtime.js";
import {
  enqueueClaimedSessionDelivery,
  releaseSessionDeliveryClaim,
} from "../../../infra/session-delivery-queue-storage.js";
import {
  SessionDeliveryDeadLetteredError,
  type SessionDeliveryRequesterBinding,
} from "../../../infra/session-delivery-queue.records.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../../runtime.js";
import {
  INTERNAL_PROVENANCE_SOURCE_CHANNEL,
  isAgentMediatedCompletionSourceTool,
  type InputProvenance,
} from "../../../sessions/input-provenance.js";
import {
  hasNetworkChildResult,
  markNetworkChildResult,
} from "../../../sessions/session-controller.child-result.js";
import { isCronSessionKey } from "../../../sessions/session-key-utils.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import {
  normalizeDeliveryContext,
  type DeliveryContext,
} from "../../../utils/delivery-context.shared.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../../utils/message-channel.js";
import { hasGeneratedMediaCompletionEvent } from "../../internal-event-contract.js";
import {
  buildAgentInternalEventContext,
  collectAgentInternalEventMedia,
  formatGeneratedMediaDeliveredForPrompt,
  type AgentInternalEvent,
} from "../../internal-events.js";
import { RUNTIME_EVENT_USER_PROMPT } from "../../internal-runtime-context.js";
import { admitCorrelatedSubagentSessionDelivery } from "../completion/subagent-completion-delivery.js";
import {
  getSubagentDepthFromSessionStore,
  getSubagentDepthFromSessionStoreInWorker,
} from "../spawn/subagent-depth.js";
import {
  resolveSubagentAnnounceTimeoutMs,
  summarizeDeliveryError,
} from "./subagent-announce-delivery-retry.js";
import {
  loadRequesterSessionEntry,
  withSubagentRequesterDelivery,
} from "./subagent-announce-delivery.runtime.js";
import { sendSubagentAnnounceDirectly } from "./subagent-announce-direct-delivery.js";
import type {
  SubagentAnnounceDeliveryResult,
  SubagentAnnounceDirectParams,
} from "./subagent-announce-dispatch.js";
import {
  resolveAnnounceOrigin,
  resolveCompletionDeliveryOrigins,
  resolveGeneratedMediaSessionDeliveryRoute,
} from "./subagent-announce-origin.js";
import { resolveRequesterStoreKey } from "./subagent-requester-store-key.js";

const log = createSubsystemLogger("agents/subagent-announce");

export { loadRequesterSessionEntry };

export function isInternalAnnounceRequesterSession(sessionKey: string | undefined): boolean {
  return getSubagentDepthFromSessionStore(sessionKey) >= 1 || isCronSessionKey(sessionKey);
}

function collectExpectedMediaFromInternalEvents(events: AgentInternalEvent[] | undefined): {
  expectedMediaUrls: string[];
  expectedMediaAttachments?: Record<string, NonNullable<AgentInternalEvent["attachments"]>[number]>;
} {
  const { mediaUrls: expectedMediaUrls, attachments } = collectAgentInternalEventMedia(events);
  const expectedMediaAttachments = Object.fromEntries(
    expectedMediaUrls.map((mediaUrl, index) => [mediaUrl, attachments[index] ?? {}]),
  );
  return {
    expectedMediaUrls,
    ...(expectedMediaUrls.length > 0 ? { expectedMediaAttachments } : {}),
  };
}

export async function deliverSubagentAnnouncement(
  params: Omit<SubagentAnnounceDirectParams, "createUserTurnTranscriptRecorder"> & {
    sourceRunId?: string;
    preparedRequester?: { binding: SessionDeliveryRequesterBinding; entry: SessionEntry };
  },
): Promise<SubagentAnnounceDeliveryResult> {
  return withSubagentRequesterDelivery(
    params.targetRequesterSessionKey,
    params,
    deliverSubagentAnnouncementBound,
  );
}

async function deliverSubagentAnnouncementBound(
  params: Parameters<typeof deliverSubagentAnnouncement>[0],
): ReturnType<typeof deliverSubagentAnnouncement> {
  const sourceOwnerChanged = () =>
    params.isSourceSessionEffectsAllowed?.() === false ||
    params.isSourceSessionAdmissionAllowed?.() === false;
  if (sourceOwnerChanged()) {
    return { delivered: false, path: "none", reason: "source_owner_changed" };
  }
  const expectedMedia = collectExpectedMediaFromInternalEvents(params.internalEvents);
  let internalEvents = params.internalEvents;
  const durableGeneratedMediaHandoff =
    expectedMedia.expectedMediaUrls.length > 0 &&
    params.expectsCompletionMessage &&
    isAgentMediatedCompletionSourceTool(params.sourceTool) &&
    hasGeneratedMediaCompletionEvent(params.internalEvents);
  let durableQueue:
    | { id: string; claimed: boolean; context: OpenClawStateWorkerContext }
    | undefined;
  if (durableGeneratedMediaHandoff) {
    try {
      const cfg = getSubagentAnnounceRuntimeConfig();
      const canonicalSessionKey =
        params.preparedRequester?.binding.sessionKey ??
        resolveRequesterStoreKey(cfg, params.targetRequesterSessionKey, params.requesterAgentId);
      const queuedRoute = resolveGeneratedMediaSessionDeliveryRoute({
        ...params,
        sessionKey: canonicalSessionKey,
      });
      const { requesterSessionOrigin, effectiveDirectOrigin } =
        resolveCompletionDeliveryOrigins(params);
      const requesterEntry =
        params.preparedRequester?.entry ??
        (await loadRequesterSessionEntry(params.targetRequesterSessionKey, params.requesterAgentId))
          .entry;
      // No external route exists for an internal-only handoff. Let the normal
      // agent final enter the owning transcript instead of requiring a message tool target.
      const sourceReplyDeliveryMode =
        queuedRoute.route.channel === INTERNAL_MESSAGE_CHANNEL
          ? "automatic"
          : completionRequiresMessageToolDelivery({
                cfg,
                requesterSessionKey: params.requesterSessionKey,
                targetRequesterSessionKey: canonicalSessionKey,
                requesterEntry,
                directOrigin: effectiveDirectOrigin,
                requesterSessionOrigin,
              })
            ? "message_tool_only"
            : "automatic";
      const queuePayload = {
        kind: "agentTurn",
        sessionKey: canonicalSessionKey,
        messageId: `${params.directIdempotencyKey}:agent-loop`,
        route: queuedRoute.route,
        ...(queuedRoute.deliveryContext ? { deliveryContext: queuedRoute.deliveryContext } : {}),
        inputProvenance: {
          kind: "inter_session",
          ...(params.sourceSessionKey ? { sourceSessionKey: params.sourceSessionKey } : {}),
          sourceChannel: INTERNAL_PROVENANCE_SOURCE_CHANNEL,
          sourceTool: params.sourceTool ?? "subagent_announce",
        },
        sourceReplyDeliveryMode,
        ...expectedMedia,
        idempotencyKey: `${params.directIdempotencyKey}:agent-loop`,
        ...(params.preparedRequester ? { requesterBinding: params.preparedRequester.binding } : {}),
      } as const;
      const queueContext = captureOpenClawStateWorkerContext();
      const enqueueContext = {
        ...queueContext,
        admission: {
          ...queueContext.admission,
          assertCurrent: () => {
            queueContext.admission.assertCurrent();
            if (sourceOwnerChanged()) {
              throw new SessionDeliveryDeadLetteredError("media completion source owner changed");
            }
          },
        },
      };
      const queued = params.sourceRunId
        ? await admitCorrelatedSubagentSessionDelivery({
            runId: params.sourceRunId,
            payload: queuePayload,
            queueContext: enqueueContext,
          })
        : await enqueueClaimedSessionDelivery(
            queuePayload,
            resolveSubagentAnnounceTimeoutMs(cfg),
            enqueueContext,
          );
      if (queued.status === "failed") {
        throw new SessionDeliveryDeadLetteredError(
          "generated media session handoff was already dead-lettered",
        );
      }
      // The queue owns produced files only. After its receipt, this live caller
      // admits the ordinary completion input; startup delivery never starts inference.
      if (queued.status !== "completed") {
        durableQueue = { id: queued.id, claimed: queued.claimed, context: queueContext };
      } else {
        const deliveredMediaContext = formatGeneratedMediaDeliveredForPrompt(
          expectedMedia.expectedMediaUrls,
        );
        internalEvents = params.internalEvents?.map((event) => ({
          ...event,
          // Delivered files must not seed the completion run's pending tool media.
          mediaUrls: undefined,
          attachments: undefined,
          replyInstruction: `${event.replyInstruction}\n\n${deliveredMediaContext}`,
        }));
      }
    } catch (error) {
      if (!(error instanceof SessionDeliveryDeadLetteredError)) {
        defaultRuntime.log(
          `[warn] Generated media session handoff could not be persisted; refusing ambiguous fallback: ${summarizeDeliveryError(error)}`,
        );
      }
      return {
        delivered: false,
        path: "none",
        reason: "completion_handoff_unavailable",
        error: summarizeDeliveryError(error),
      };
    }
  }

  if (durableQueue) {
    if (durableQueue.claimed) {
      await releaseSessionDeliveryClaim(durableQueue.id, durableQueue.context).catch(
        (error: unknown) => {
          defaultRuntime.log(
            `[warn] Generated media session handoff lease release failed; durable recovery remains pending: ${summarizeDeliveryError(error)}`,
          );
        },
      );
    }
    await scheduleSessionDelivery(durableQueue.id, durableQueue.context).catch((error: unknown) => {
      defaultRuntime.log(
        `[warn] Generated media session handoff retry scheduling failed; durable recovery remains pending: ${summarizeDeliveryError(error)}`,
      );
    });
    return { delivered: false, path: "queued" };
  }

  const runtimeContextFragments = buildAgentInternalEventContext(internalEvents);
  let createCompletionUserTurnTranscriptRecorder:
    | ((sessionId: string) => UserTurnTranscriptRecorder)
    | undefined;
  if (params.expectsCompletionMessage) {
    const directIdempotencyKey = params.directIdempotencyKey;
    const requesterAgentId = params.requesterAgentId;
    const sourceSessionKey = params.sourceSessionKey;
    const sourceTool = params.sourceTool;
    const targetRequesterSessionKey = params.targetRequesterSessionKey;
    const transcriptMessage = runtimeContextFragments.length
      ? RUNTIME_EVENT_USER_PROMPT
      : params.triggerMessage;
    const provenance: InputProvenance = {
      kind: "inter_session",
      ...(sourceSessionKey ? { sourceSessionKey } : {}),
      sourceChannel: INTERNAL_PROVENANCE_SOURCE_CHANNEL,
      sourceTool: sourceTool ?? "subagent_announce",
    };
    // The recorder guards the exact requester session the completion steers into.
    createCompletionUserTurnTranscriptRecorder = (sessionId) => {
      const receivingOperation = hasNetworkChildResult(params.controllerInput)
        ? params.controllerInput?.mailbox.owner.active
        : undefined;
      return createUserTurnTranscriptRecorder({
        input: {
          text: transcriptMessage,
          subagentCompletions: params.subagentCompletions,
          idempotencyKey: `${directIdempotencyKey}:active-wake`,
          provenance,
        },
        target: async () => {
          const loaded = await loadRequesterSessionEntry(
            targetRequesterSessionKey,
            requesterAgentId,
          );
          if (!loaded.entry || loaded.entry.sessionId?.trim() !== sessionId || !loaded.agentId) {
            return undefined;
          }
          return {
            sessionId,
            expectedSessionId: sessionId,
            sessionKey: loaded.canonicalKey,
            sessionEntry: loaded.entry,
            ...(loaded.storePath ? { storePath: loaded.storePath } : {}),
            agentId: loaded.agentId,
            config: loaded.cfg,
          };
        },
        onMessagePersisted: receivingOperation
          ? () => markNetworkChildResult(receivingOperation)
          : undefined,
        errorContext: "active requester completion transcript",
      });
    };
  }
  if (sourceOwnerChanged()) {
    return { delivered: false, path: "none", reason: "source_owner_changed" };
  }
  if (params.signal?.aborted) {
    return { delivered: false, path: "none", error: summarizeDeliveryError(params.signal.reason) };
  }
  let directError: unknown;
  const delivery = await sendSubagentAnnounceDirectly({
    ...params,
    internalEvents,
    createUserTurnTranscriptRecorder: createCompletionUserTurnTranscriptRecorder,
    onDeliveryError: (error) => {
      directError = error;
      params.onDeliveryError?.(error);
    },
  });
  if (
    delivery.error &&
    !delivery.delivered &&
    delivery.path === "direct" &&
    (params.expectsCompletionMessage ||
      params.sourceTool === "subagent_announce" ||
      params.sourceTool === "subagent_settle")
  ) {
    const source = params.sourceRunId
      ? `run ${params.sourceRunId}`
      : `session ${params.sourceSessionKey ?? params.requesterSessionKey}`;
    log.warn(`Subagent completion direct announce failed for ${source}`, {
      err: directError ?? delivery.error,
      runId: params.sourceRunId,
      requesterSessionKey: params.targetRequesterSessionKey,
      sourceTool: params.sourceTool,
      directIdempotencyKey: params.directIdempotencyKey,
    });
  }
  return {
    ...delivery,
    // Phase names describe the dispatch stage, even when direct delivery steers internally.
    phases: [
      {
        phase: "direct-primary",
        delivered: delivery.delivered,
        path: delivery.path,
        deliveredAt: delivery.deliveredAt,
        enqueuedAt: delivery.enqueuedAt,
        ...(delivery.reason ? { reason: delivery.reason } : {}),
        error: delivery.error,
      },
    ],
  };
}

/** A queued-too-long notice; it changes nothing, so its requester turn decides what to do. */
export async function deliverSubagentStallNotice(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterOrigin?: DeliveryContext;
  sourceSessionKey: string;
  noticeId: string;
  text: string;
  resolveGatewayContext: GatewayContextResolver;
}): Promise<SubagentAnnounceDeliveryResult> {
  return await withPluginRuntimeGatewayContextResolver(params.resolveGatewayContext, async () => {
    const { requesterSessionKey, requesterAgentId } = params;
    const requesterIsSubagent =
      (await getSubagentDepthFromSessionStoreInWorker(requesterSessionKey, {
        cfg: getSubagentAnnounceRuntimeConfig(),
        agentId: requesterAgentId,
      })) >= 1 || isCronSessionKey(requesterSessionKey);
    const requesterSessionOrigin = normalizeDeliveryContext(params.requesterOrigin);
    return await deliverSubagentAnnouncement({
      requesterSessionKey,
      requesterAgentId,
      targetRequesterSessionKey: requesterSessionKey,
      triggerMessage: params.text,
      requesterSessionOrigin,
      directOrigin: requesterIsSubagent
        ? requesterSessionOrigin
        : resolveAnnounceOrigin(
            (await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId)).entry,
            requesterSessionOrigin,
          ),
      sourceSessionKey: params.sourceSessionKey,
      sourceTool: "subagent_stall",
      requesterIsSubagent,
      expectsCompletionMessage: false,
      directIdempotencyKey: params.noticeId,
      resolveGatewayContext: params.resolveGatewayContext,
    });
  });
}

import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { completionRequiresMessageToolDelivery } from "../../../auto-reply/reply/completion-delivery-policy.js";
import { getRuntimeConfig as getSubagentAnnounceRuntimeConfig } from "../../../config/config.js";
import { findTranscriptEvent } from "../../../config/sessions/session-transcript-match.js";
import { scheduleSessionDelivery } from "../../../infra/session-delivery-queue-runtime.js";
import {
  enqueueClaimedSessionDelivery,
  releaseSessionDeliveryClaim,
} from "../../../infra/session-delivery-queue-storage.js";
import { SessionDeliveryDeadLetteredError } from "../../../infra/session-delivery-queue.records.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { resolveChannelMediaLimit } from "../../../media/configured-max-bytes.js";
import { formatExactMediaSize } from "../../../media/store.shared.js";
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
import { getSubagentDepthFromSessionStore } from "../spawn/subagent-depth.js";
import {
  resolveSubagentAnnounceTimeoutMs,
  summarizeDeliveryError,
} from "./subagent-announce-delivery-retry.js";
import {
  loadRequesterSessionEntry,
  loadSessionEntryByKey,
  withSubagentRequesterDelivery,
} from "./subagent-announce-delivery.runtime.js";
import { sendSubagentAnnounceDirectly } from "./subagent-announce-direct-delivery.js";
import type {
  SubagentAnnounceDeliveryResult,
  SubagentAnnounceDirectParams,
} from "./subagent-announce-dispatch.js";
import {
  resolveCompletionDeliveryOrigins,
  resolveGeneratedMediaSessionDeliveryRoute,
} from "./subagent-announce-origin.js";
import { resolveRequesterStoreKey } from "./subagent-requester-store-key.js";

const log = createSubsystemLogger("agents/subagent-announce");

export { loadRequesterSessionEntry, loadSessionEntryByKey, resolveSubagentAnnounceTimeoutMs };

export function isInternalAnnounceRequesterSession(sessionKey: string | undefined): boolean {
  return (
    getSubagentDepthFromSessionStore(sessionKey, { lineageOnly: true }) >= 1 ||
    isCronSessionKey(sessionKey)
  );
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
    runTurn?: (
      run: () => Promise<SubagentAnnounceDeliveryResult>,
      filesSent: boolean,
    ) => Promise<SubagentAnnounceDeliveryResult>;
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
  let inputAttachments = params.inputAttachments;
  let filesSent = false;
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
        inputAttachments = undefined;
        const failure = params.preparedRequester
          ? await findTranscriptEvent(
              { ...params.preparedRequester.binding, env: queueContext.environment },
              {
                kind: "custom-entry",
                customType: `openclaw.generated-media-upload-failure:${queued.id}`,
              },
            ).catch(() => undefined)
          : undefined;
        const failureData = asOptionalRecord(asOptionalRecord(failure?.event)?.data);
        if (
          failureData?.reason !== "too-large" ||
          typeof failureData.maxBytes !== "number" ||
          !Number.isFinite(failureData.maxBytes) ||
          failureData.maxBytes <= 0
        ) {
          throw new SessionDeliveryDeadLetteredError(
            "generated media session handoff was already dead-lettered",
          );
        }
        const limit = resolveChannelMediaLimit({
          cfg,
          channel: queuedRoute.route.channel,
          accountId: queuedRoute.route.accountId,
          direction: "outbound",
        });
        const outboundLimitKnown = limit.source !== "default" && limit.source !== "agent";
        const limitMessage = `${formatExactMediaSize(
          outboundLimitKnown
            ? Math.min(limit.maxBytes, failureData.maxBytes)
            : failureData.maxBytes,
        )} limit`;
        const preparationLimit = formatExactMediaSize(failureData.maxBytes);
        internalEvents = params.internalEvents?.map((event) => ({
          ...event,
          mediaUrls: undefined,
          attachments: undefined,
          result: [
            `The generated file was not uploaded because it exceeded a media preparation limit of ${preparationLimit}.`,
            `${outboundLimitKnown ? "Outbound" : "Preparation"} guidance: ${limitMessage}.`,
          ].join(" "),
          replyInstruction: [
            "Generation succeeded, but media preparation rejected the file before upload.",
            "Use the outbound limit when known, not the preparation ceiling. Otherwise the outbound limit depends on the media kind and may be lower; do not present the preparation ceiling as the platform upload limit.",
            "Do not replay the original attachments blindly. Check delivery before retrying. Only offer to resize or reshare an original if you can access it through the current tools; otherwise offer a new generation, clearly described as new.",
            "Explain in plain words that the file is too large to send to the destination. Give a sending limit only when it is known. Do not mention configuration keys, operators, or preparation internals. Continue recovery where possible. Do not claim that the files were delivered.",
            "Keep internal task/session details private.",
          ].join("\n"),
        }));
      } else if (queued.status !== "completed") {
        durableQueue = { id: queued.id, claimed: queued.claimed, context: queueContext };
      } else {
        filesSent = true;
        const deliveredMediaContext = formatGeneratedMediaDeliveredForPrompt(
          expectedMedia.expectedMediaUrls,
        );
        internalEvents = params.internalEvents?.map((event) => ({
          ...event,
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
  const announce = () =>
    sendSubagentAnnounceDirectly({
      ...params,
      internalEvents,
      inputAttachments,
      createUserTurnTranscriptRecorder: createCompletionUserTurnTranscriptRecorder,
      onDeliveryError: (error) => {
        directError = error;
        params.onDeliveryError?.(error);
      },
    });
  const delivery = await (params.runTurn ? params.runTurn(announce, filesSent) : announce());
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

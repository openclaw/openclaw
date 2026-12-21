import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
  deferGatewayTranscriptAppendAfterActiveTurn,
  type DeferredCommandExchangeOutcome,
  prepareCommandTranscriptReply,
  shouldDeferDeliveredCommandExchange,
} from "../../config/sessions/command-transcript.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  projectAssistantDisplayContent,
  readAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import { combineNonStreamingReplyParts } from "../../shared/text/trim-code-text.js";
import { appendChatCanvasBlocksToMessage } from "../chat-display-projection.canvas.js";
import { attachManagedOutgoingMediaToMessage } from "../managed-image-attachments.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import {
  extractAssistantDisplayText,
  hasAssistantDisplayMediaContent,
  hasManagedOutgoingAssistantContent,
  hasVisibleAssistantFinalMessage,
  stripManagedOutgoingAssistantContentBlocks,
} from "./chat-assistant-content.js";
import {
  broadcastChatFinal,
  broadcastChatTerminal,
  broadcastSideResult,
  isBtwReplyPayload,
} from "./chat-broadcast.js";
import { projectChatCommandDisplay, redactChatCommandContent } from "./chat-command-display.js";
import { prepareWebchatReplyMediaForDisplay } from "./chat-reply-media.js";
import {
  buildTranscriptReplyTextFromInputs,
  readChatSendReplyPayload,
  selectChatSendFinalReplyInputs,
  type DeliveredChatSendReply,
} from "./chat-send-command-replies.js";
import {
  createChatSendReplyFinalizationAuthority,
  type ChatSendReplyFinalizationParams,
} from "./chat-send-delivery-authority.js";
import {
  appendInjectedAssistantMessageToTranscript,
  type GatewayInjectedTtsSupplementMarker,
} from "./chat-transcript-inject.js";
import { buildMediaOnlyTtsSupplementTranscriptMarker } from "./chat-tts-markers.js";
import type { GatewayChatUserTurnPersist } from "./chat-user-turn-recorder.js";

export const retainCommittedChatReplyMedia: NonNullable<
  Parameters<typeof appendInjectedAssistantMessageToTranscript>[0]["onMessageCommitted"]
> = (receipt, acceptCompletion) => {
  const blocks = readAssistantDisplayContent(receipt.message);
  if (hasManagedOutgoingAssistantContent(blocks)) {
    acceptCompletion(async () => {
      await attachManagedOutgoingMediaToMessage({ messageId: receipt.messageId, blocks });
    });
  }
};

type TranscriptMirrorOwner = {
  agentId?: string;
  expectedSessionId?: string;
  sessionKey: string;
};

type TranscriptMirrorResolution =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "blocked"; owner: TranscriptMirrorOwner }
  | { kind: "owner"; owner: TranscriptMirrorOwner };

function matchesTranscriptSessionId(
  entry: { sessionId: string } | undefined,
  sessionId: string | undefined,
): boolean {
  return sessionId !== undefined && entry?.sessionId === sessionId;
}

function resolveTranscriptMirrorOwner(
  payloads: readonly ReplyPayload[],
): TranscriptMirrorResolution {
  const owners = payloads.map(
    (payload) => getReplyPayloadMetadata(payload)?.sourceReplyTranscriptMirror,
  );
  if (
    owners.every(
      (owner) => owner?.expectedSessionId === undefined && !owner?.transcriptWriteBlocked,
    )
  ) {
    return { kind: "none" };
  }
  const first = owners[0];
  if (!first) {
    return { kind: "invalid" };
  }
  const sessionKey = first.sessionKey.trim();
  const expectedSessionId = first.expectedSessionId?.trim();
  if (
    !sessionKey ||
    (!first.transcriptWriteBlocked && !expectedSessionId) ||
    owners.some(
      (owner) =>
        (first.transcriptWriteBlocked && !owner?.transcriptWriteBlocked) ||
        owner?.sessionKey.trim() !== sessionKey ||
        owner.expectedSessionId?.trim() !== expectedSessionId ||
        owner.agentId !== first.agentId ||
        (!first.transcriptWriteBlocked && owner.transcriptWriteBlocked === true),
    )
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: first.transcriptWriteBlocked ? "blocked" : "owner",
    owner: {
      sessionKey,
      ...(expectedSessionId ? { expectedSessionId } : {}),
      ...(first.agentId ? { agentId: first.agentId } : {}),
    },
  };
}

function readDeferredCommandDestination(receipt: unknown):
  | {
      sessionId: string;
      storePath: string;
      agentId?: string;
      sessionKey?: string;
    }
  | undefined {
  const admission = asOptionalRecord(asOptionalRecord(receipt)?.admission);
  const sessionId = typeof admission?.sessionId === "string" ? admission.sessionId.trim() : "";
  const storePath = typeof admission?.storePath === "string" ? admission.storePath.trim() : "";
  if (!sessionId || !storePath) {
    return undefined;
  }
  const agentId = typeof admission?.agentId === "string" ? admission.agentId.trim() : "";
  const sessionKey = typeof admission?.sessionKey === "string" ? admission.sessionKey.trim() : "";
  return {
    sessionId,
    storePath,
    ...(agentId ? { agentId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
  };
}

async function persistDeferredCommandInput(
  params: {
    resolveDeferredCommandInputSessionId?: () => Promise<string | undefined>;
  },
  persist: GatewayChatUserTurnPersist,
) {
  const expectedSessionId = await params.resolveDeferredCommandInputSessionId?.();
  return persist(expectedSessionId ? { expectedSessionId } : undefined);
}

function buildChatSendBtwSideResult(deliveredReplies: readonly DeliveredChatSendReply[]) {
  const replies = deliveredReplies
    .map((entry) => readChatSendReplyPayload(entry.input))
    .filter(isBtwReplyPayload);
  const text = combineNonStreamingReplyParts(replies.map((payload) => payload.text));
  if (replies.length === 0 || !text) {
    return undefined;
  }
  return {
    question: expectDefined(replies[0], "btw replies entry at 0").btw.question.trim(),
    text,
    isError: replies.some((payload) => payload.isError),
  };
}

export async function finalizeChatSendDispatchedReplies(
  params: ChatSendReplyFinalizationParams & {
    deliveredReplies: readonly DeliveredChatSendReply[];
    foldCommandBlocks: boolean;
    persistUserTurnTranscript: GatewayChatUserTurnPersist;
    suppressReplies: boolean;
    runtimeOwnsTranscript?: boolean;
    state: "final" | "aborted";
    stopReason?: string;
    commandText?: string;
    requesterConnId?: string;
    retainDeferredCommandPersistence?: () => () => void;
    assertDeferredCommandDestination?: () => void;
    resolveDeferredCommandInputSessionId?: () => Promise<string | undefined>;
  },
): Promise<ReplyPayload | undefined> {
  const {
    context,
    deliveredReplies,
    emitFirstAssistantServerTiming,
    foldCommandBlocks,
    persistUserTurnTranscript,
    session,
    suppressReplies,
  } = params;
  const { agentId, backingSessionId, cfg, clientRunId, sessionKey, sessionLoadOptions } = session;
  const stopReason = params.state === "aborted" ? "aborted" : "stop";
  const btwResult = buildChatSendBtwSideResult(deliveredReplies);
  if (btwResult) {
    broadcastSideResult({
      context,
      payload: {
        kind: "btw",
        runId: clientRunId,
        sessionKey,
        ...(agentId ? { agentId } : {}),
        ...btwResult,
        ts: Date.now(),
      },
    });
    broadcastChatFinal({
      terminalEntry: params.terminalEntry,
      context,
      runId: clientRunId,
      sessionKey,
      agentId,
    });
    return {
      text: btwResult.text,
      btw: { question: btwResult.question },
      isError: btwResult.isError,
    };
  }

  const runtimeOwnsTranscript = params.runtimeOwnsTranscript === true;
  const contextFreeCommand =
    !runtimeOwnsTranscript &&
    deliveredReplies.length > 0 &&
    deliveredReplies.every(({ input }) => {
      const payload = readChatSendReplyPayload(input);
      const metadata = getReplyPayloadMetadata(payload);
      return (
        metadata?.commandReply === true &&
        metadata.contextFreeCommand === true &&
        metadata.assistantTranscriptOwned !== true
      );
    });
  const selectedInputs = selectChatSendFinalReplyInputs({
    deliveredReplies,
    foldCommandBlocks,
    suppressReplies,
  });
  const rawFinalPayloads = selectedInputs.map(readChatSendReplyPayload);
  const { authorizeDelivery, captureMediaScope, release } =
    await createChatSendReplyFinalizationAuthority(params, rawFinalPayloads, () =>
      broadcastChatFinal({
        context,
        runId: clientRunId,
        sessionKey,
        agentId,
        terminalEntry: params.terminalEntry,
      }),
    );
  try {
    const transcriptMirrorResolution = resolveTranscriptMirrorOwner(rawFinalPayloads);
    const transcriptMirrorOwner =
      transcriptMirrorResolution.kind === "owner" || transcriptMirrorResolution.kind === "blocked"
        ? transcriptMirrorResolution.owner
        : undefined;
    const mediaScope = await captureMediaScope();
    if (!mediaScope) {
      return undefined;
    }
    const sourceSession = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: context.getRuntimeConfig(),
      key: sessionKey,
      ...sessionLoadOptions,
      projection: [],
    });
    const requestedTranscriptSession = transcriptMirrorOwner
      ? await loadGatewaySessionEntryReadOnlyInWorker({
          cfg: context.getRuntimeConfig(),
          key: transcriptMirrorOwner.sessionKey,
          ...sessionLoadOptions,
          ...(transcriptMirrorOwner.agentId ? { agentId: transcriptMirrorOwner.agentId } : {}),
          projection: [],
        })
      : undefined;
    const useTranscriptMirrorOwner = Boolean(
      transcriptMirrorResolution.kind === "owner" &&
      transcriptMirrorOwner &&
      matchesTranscriptSessionId(
        requestedTranscriptSession?.entry,
        transcriptMirrorOwner.expectedSessionId,
      ),
    );
    if (transcriptMirrorResolution.kind === "owner" && !useTranscriptMirrorOwner) {
      context.logGateway.warn(
        `webchat transcript append skipped: binding-owned session changed before finalization`,
      );
    }
    if (transcriptMirrorResolution.kind === "invalid") {
      context.logGateway.warn(
        `webchat transcript append skipped: inconsistent binding-owned transcript metadata`,
      );
    }
    if (transcriptMirrorResolution.kind === "blocked") {
      context.logGateway.warn(
        `webchat transcript append skipped: binding-owned user turn was not persisted`,
      );
    }
    const canAppendAssistantTranscript =
      transcriptMirrorResolution.kind === "none" || useTranscriptMirrorOwner;
    const transcriptSessionKey =
      useTranscriptMirrorOwner && transcriptMirrorOwner
        ? transcriptMirrorOwner.sessionKey
        : sessionKey;
    const transcriptAgentId =
      useTranscriptMirrorOwner && transcriptMirrorOwner
        ? (transcriptMirrorOwner.agentId ?? agentId)
        : agentId;
    const resolvedTranscriptSession =
      useTranscriptMirrorOwner && requestedTranscriptSession
        ? requestedTranscriptSession
        : sourceSession;
    const { storePath: latestStorePath, entry: latestEntry } = resolvedTranscriptSession;
    const sessionId = latestEntry?.sessionId ?? backingSessionId ?? clientRunId;
    const {
      payloads: finalPayloads,
      inputs: finalInputs,
      mediaMessage,
      assistantContent,
      persistedAssistantContent,
      broadcastContent: broadcastAssistantContent,
      managedMediaPrepareFailed,
    } = await prepareWebchatReplyMediaForDisplay({
      scope: mediaScope,
      storePath: sourceSession.storePath,
      transcriptTarget: { sessionKey: transcriptSessionKey, agentId: transcriptAgentId },
      inputs: selectedInputs,
      abortSignal: params.abortSignal,
      includeSensitiveMedia: false,
      includeSensitiveDisplay: true,
      logGateway: context.logGateway,
    });
    const ttsSupplementMarker = finalPayloads
      .map((payload) => buildMediaOnlyTtsSupplementTranscriptMarker(payload))
      .find((marker): marker is GatewayInjectedTtsSupplementMarker => Boolean(marker));
    const storedContent =
      params.commandText === undefined
        ? persistedAssistantContent
        : redactChatCommandContent(persistedAssistantContent, params.commandText);
    const persistedContentForAppend = hasAssistantDisplayMediaContent(storedContent)
      ? storedContent
      : undefined;
    const displayReply =
      extractAssistantDisplayText(assistantContent) ??
      buildTranscriptReplyTextFromInputs(finalInputs);
    const transcriptDisplayReply = displayReply?.trim() ?? "";
    const rawTranscriptReply =
      mediaMessage?.transcriptText ||
      (managedMediaPrepareFailed
        ? transcriptDisplayReply
        : buildTranscriptReplyTextFromInputs(finalInputs)) ||
      transcriptDisplayReply;
    const transcriptReply =
      params.commandText === undefined
        ? rawTranscriptReply
        : prepareCommandTranscriptReply(params.commandText, rawTranscriptReply);
    let message: Record<string, unknown> | undefined;
    const payloadOwnsAssistantTranscript = rawFinalPayloads.some(
      (payload) => getReplyPayloadMetadata(payload)?.assistantTranscriptOwned === true,
    );
    const shouldAppendAssistantTranscript = Boolean(
      ((!runtimeOwnsTranscript && !payloadOwnsAssistantTranscript) || useTranscriptMirrorOwner) &&
      canAppendAssistantTranscript &&
      (transcriptReply || persistedContentForAppend?.length),
    );
    const directCommand =
      params.commandText !== undefined &&
      params.state === "final" &&
      !useTranscriptMirrorOwner &&
      matchesTranscriptSessionId(latestEntry, backingSessionId) &&
      latestStorePath === session.storePath;
    const commandText = params.commandText;
    const deferCommandTranscript =
      !runtimeOwnsTranscript &&
      !contextFreeCommand &&
      commandText !== undefined &&
      rawFinalPayloads.length > 0 &&
      rawFinalPayloads.every(
        (payload) => getReplyPayloadMetadata(payload)?.commandReply === true,
      ) &&
      shouldDeferDeliveredCommandExchange({
        sessionKey: transcriptSessionKey,
        agentId: transcriptAgentId,
        storePath: latestStorePath,
        config: cfg,
      });
    if (deferCommandTranscript && commandText !== undefined) {
      const deferredReplyEventId = randomUUID();
      if (authorizeDelivery("transcript append")) {
        const releaseDeferredPersistence = params.retainDeferredCommandPersistence?.();
        const requesterConnId = params.requesterConnId;
        const notifyHistoryFailure = (destinationChanged: boolean) => {
          if (!requesterConnId) {
            return;
          }
          context.broadcastToConnIds(
            "agent",
            {
              runId: clientRunId,
              sessionKey,
              ...(agentId ? { agentId } : {}),
              seq: 0,
              stream: "notice",
              ts: Date.now(),
              data: {
                phase: "command_history_not_saved",
                message: destinationChanged
                  ? "Command history was not saved because the session changed."
                  : "Command history could not be saved.",
              },
            },
            new Set([requesterConnId]),
            { sessionKeys: [sessionKey] },
          );
        };
        try {
          void deferGatewayTranscriptAppendAfterActiveTurn(
            {
              sessionKey: transcriptSessionKey,
              agentId: transcriptAgentId,
              storePath: latestStorePath,
              config: cfg,
              persistDeferredInput: () =>
                persistDeferredCommandInput(params, persistUserTurnTranscript),
              onDeferredSettled: releaseDeferredPersistence,
            },
            async (receipt): Promise<DeferredCommandExchangeOutcome> => {
              if (!shouldAppendAssistantTranscript) {
                return { ok: true };
              }
              const committed = readDeferredCommandDestination(receipt);
              const appended = await appendInjectedAssistantMessageToTranscript({
                sessionKey: committed?.sessionKey ?? transcriptSessionKey,
                message: transcriptReply,
                ...(persistedContentForAppend?.length
                  ? { content: persistedContentForAppend }
                  : {}),
                sessionId: committed?.sessionId ?? sessionId,
                storePath: committed?.storePath ?? latestStorePath,
                agentId: committed?.agentId ?? transcriptAgentId,
                idempotencyKey: clientRunId,
                ...(directCommand ? { commandRunId: clientRunId } : {}),
                eventId: deferredReplyEventId,
                stopReason,
                ttsSupplement: ttsSupplementMarker,
                assertCurrent: params.assertDeferredCommandDestination,
                config: cfg,
                onMessageCommitted: retainCommittedChatReplyMedia,
              });
              return appended.ok
                ? { ok: true }
                : {
                    ok: false,
                    reason: appended.destinationChanged
                      ? "destination changed"
                      : "transcript recording failed",
                  };
            },
          ).then(
            (outcome) => {
              if (outcome.ok) {
                return;
              }
              const historyFailure = `deferred command transcript not recorded (${outcome.reason}) for session ${transcriptSessionKey}`;
              if (outcome.reason === "destination changed") {
                context.logGateway.debug(historyFailure);
              } else {
                context.logGateway.warn(historyFailure);
              }
              notifyHistoryFailure(outcome.reason === "destination changed");
            },
            (error: unknown) => {
              context.logGateway.warn(
                `deferred command transcript not recorded (${formatErrorMessage(error)}) for session ${transcriptSessionKey}`,
              );
              notifyHistoryFailure(false);
            },
          );
        } catch (error) {
          releaseDeferredPersistence?.();
          throw error;
        }
        const liveAssistantContent = broadcastAssistantContent?.length
          ? broadcastAssistantContent.map((block) => ({ ...block }))
          : assistantContent;
        const liveDisplayReply = extractAssistantDisplayText(liveAssistantContent) ?? displayReply;
        message = applyAssistantDeliveryDirectives({
          role: "assistant",
          ...(liveAssistantContent?.length ? { content: liveAssistantContent } : {}),
          ...(liveDisplayReply ? { text: liveDisplayReply } : {}),
          timestamp: Date.now(),
          ...(ttsSupplementMarker ? { openclawTtsSupplement: ttsSupplementMarker } : {}),
          __openclaw: { id: deferredReplyEventId },
        });
      }
    } else {
      if (contextFreeCommand) {
        await persistUserTurnTranscript({ contextFreeCommand: true });
      } else {
        await persistUserTurnTranscript();
      }
      if (!authorizeDelivery("transcript append")) {
        return undefined;
      }
      if (shouldAppendAssistantTranscript) {
        const appended = await appendInjectedAssistantMessageToTranscript({
          sessionKey: transcriptSessionKey,
          message: transcriptReply,
          ...(persistedContentForAppend?.length ? { content: persistedContentForAppend } : {}),
          sessionId,
          storePath: latestStorePath,
          agentId: transcriptAgentId,
          idempotencyKey: clientRunId,
          ...(directCommand ? { commandRunId: clientRunId } : {}),
          stopReason,
          ttsSupplement: ttsSupplementMarker,
          ...(contextFreeCommand ? { contextFreeCommand: true } : {}),
          config: cfg,
          onMessageCommitted: retainCommittedChatReplyMedia,
        });
        if (appended.commandConflict) {
          throw new Error(appended.error);
        }
        if (appended.ok) {
          message = broadcastAssistantContent?.length
            ? applyAssistantDeliveryDirectives({
                ...(appended.message ? projectAssistantDisplayContent(appended.message) : {}),
                content: broadcastAssistantContent.map((block) => ({ ...block })),
              })
            : appended.message;
          if (params.commandText !== undefined && message && appended.messageId) {
            // The append receipt owns the durable row ID; raw append bodies can lack it.
            // Private command display must survive the later canonical history projection.
            message = {
              ...message,
              __openclaw: {
                ...asOptionalRecord(message["__openclaw"]),
                id: appended.messageId,
              },
            };
          }
        } else {
          context.logGateway.warn(
            `webchat transcript append failed: ${appended.error ?? "unknown error"}`,
          );
          const fallbackAssistantContent =
            stripManagedOutgoingAssistantContentBlocks(persistedAssistantContent) ??
            stripManagedOutgoingAssistantContentBlocks(assistantContent);
          const fallbackText =
            extractAssistantDisplayText(fallbackAssistantContent) ?? displayReply;
          message = {
            role: "assistant",
            ...(fallbackAssistantContent?.length
              ? { content: fallbackAssistantContent }
              : fallbackText
                ? { content: [{ type: "text", text: fallbackText }] }
                : {}),
            ...(fallbackText ? { text: fallbackText } : {}),
            timestamp: Date.now(),
            ...(ttsSupplementMarker ? { openclawTtsSupplement: ttsSupplementMarker } : {}),
            stopReason,
            usage: { input: 0, output: 0, totalTokens: 0 },
          };
        }
      }
    }
    if (message === undefined && broadcastAssistantContent?.length) {
      message = {
        role: "assistant",
        content: broadcastAssistantContent,
        text: extractAssistantDisplayText(broadcastAssistantContent) ?? "",
        timestamp: Date.now(),
        stopReason,
        usage: { input: 0, output: 0, totalTokens: 0 },
      };
    }
    if (!authorizeDelivery("broadcast")) {
      return undefined;
    }
    const run = context.chatRunState.runs.get(clientRunId);
    if (!suppressReplies && run?.bufferIsCurrent?.() !== false) {
      message = appendChatCanvasBlocksToMessage(message, run?.canvasBlocks ?? []);
    }
    if (hasVisibleAssistantFinalMessage(message)) {
      emitFirstAssistantServerTiming();
    }
    const projection = projectChatCommandDisplay(
      message,
      params.commandText,
      params.requesterConnId,
    );
    broadcastChatTerminal({
      terminalEntry: params.terminalEntry,
      context,
      runId: clientRunId,
      sessionKey,
      agentId,
      ...projection,
      state: params.state,
      stopReason: params.stopReason,
    });
  } finally {
    release();
  }
  return undefined;
}

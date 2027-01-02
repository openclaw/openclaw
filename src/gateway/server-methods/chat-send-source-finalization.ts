import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isQueueStatusNotice,
  isReplyPayloadStatusNotice,
} from "../../auto-reply/reply-payload.js";
import type { QueuedFollowupReplyBatch } from "../../auto-reply/reply/queue/types.js";
import type { ReplyDispatchOperation } from "../../auto-reply/reply/reply-dispatcher.types.js";
import {
  readStalledRetryCompletion,
  type StalledRetryFacts,
} from "../../auto-reply/reply/stalled-retry-completion.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { recordGatewaySessionRunFailure } from "../../sessions/session-run-error.js";
import { captureChatAbortRegistrationGuard } from "../chat-abort-lifecycle-internal.js";
import { appendChatCanvasBlocksToMessage } from "../chat-display-projection.canvas.js";
import { attachManagedOutgoingMediaToMessage } from "../managed-image-attachments.js";
import { captureNotificationRunFacts } from "../notification-run-facts.js";
import { projectChatTerminalMessage } from "../server-chat-live-text.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import {
  ABORTED_PARTIAL_PERSISTENCE_WARNING,
  captureAbortedPartial,
  prepareChatAbortSessionSnapshot,
  requireCapturedSessionStore,
} from "./chat-aborted-partial.js";
import {
  extractAssistantDisplayText,
  hasAssistantDisplayMediaContent,
  hasManagedOutgoingAssistantContent,
  hasVisibleAssistantFinalMessage,
  stripManagedOutgoingAssistantContentBlocks,
} from "./chat-assistant-content.js";
import {
  broadcastChatDelta,
  broadcastChatError,
  broadcastChatFinal,
  broadcastChatQueueNotice,
  broadcastChatTerminal,
  isSourceReplyTranscriptMirrorPayload,
} from "./chat-broadcast.js";
import { withPreparedWebchatReplyMedia } from "./chat-reply-media.js";
import {
  readChatSendReplyPayload,
  replaceChatSendReplyPayload,
  type DeliveredChatSendReply,
} from "./chat-send-command-replies.js";
import {
  createChatSendReplyFinalizationAuthority,
  type ChatSendReplyFinalizationParams,
} from "./chat-send-delivery-authority.js";
import type { BoundCommittedMediaSettlement } from "./chat-transcript-media-enrichment.js";
import {
  assistantTranscriptScope,
  persistAbortedPartial,
  publishAssistantTranscriptRewrite,
  rewriteSourceReplyTranscriptMirrors,
  type SourceReplyContentState,
  type SourceReplyTranscriptMirror,
  type SourceReplyTranscriptRewrite,
} from "./chat-transcript-persistence.js";
import { readCommittedSourceReplyContent } from "./chat-transcript-source-reply-owner.js";

function selectChatSendAgentReplyInputs(params: {
  deliveredReplies: readonly DeliveredChatSendReply[];
  hasReturnedAgentErrorPayloads: boolean;
}): ReplyDispatchOperation[] {
  return params.deliveredReplies
    .filter((entry) => {
      const payload = readChatSendReplyPayload(entry.input);
      return getReplyPayloadMetadata(payload)?.sessionWriterDeliveryAuthority ||
        isSourceReplyTranscriptMirrorPayload(payload)
        ? entry.kind === "final" && payload.isError !== true
        : !params.hasReturnedAgentErrorPayloads && isReplyPayloadStatusNotice(payload);
    })
    .map((entry) => entry.input);
}

type ChatSendAgentReplyFinalization =
  | { kind: "delivered"; hasSourceReplyTranscriptMirror: boolean }
  | { kind: "dropped"; reason: "no-visible-content" };

async function saveStalledRetry(params: {
  context: ChatSendReplyFinalizationParams["context"];
  session: ChatSendReplyFinalizationParams["session"];
  runId: string;
  stalled: StalledRetryFacts;
  notice: string;
  partial: { text?: string; displayText?: string } | undefined;
  onWaiting: () => void;
}): Promise<string | undefined> {
  const { context, runId, notice, partial } = params;
  const { sessionId, previousWriterRunId, target } = params.stalled;
  const { sessionKey, agentId } = params.session;
  const session = requireCapturedSessionStore(
    await prepareChatAbortSessionSnapshot({
      cfg: context.getRuntimeConfig(),
      key: sessionKey,
      agentId,
    }),
    target,
  );
  let warning: string | undefined;
  if (partial?.text?.trim()) {
    try {
      warning = await persistAbortedPartial({
        context,
        snapshot: captureAbortedPartial({
          runId,
          sessionKey,
          sessionId,
          agentId,
          text: partial.text,
          displayText: partial.displayText,
          abortOrigin: "rpc",
          session,
        }),
        producerSettled: true,
        onWaiting: params.onWaiting,
        previousWriterRunId,
      });
    } catch (error) {
      context.logGateway.warn(
        `stalled retry transcript append failed: ${formatErrorMessage(error)}`,
      );
      warning = ABORTED_PARTIAL_PERSISTENCE_WARNING;
    }
  }
  try {
    if (!session.ok) {
      throw session.error;
    }
    await recordGatewaySessionRunFailure({
      target: {
        agentId: session.value.agentId,
        sessionKey: session.value.canonicalKey,
        sessionId,
        storePath: session.value.storePath,
      },
      runId,
      error: notice,
      notice,
    });
  } catch (error) {
    context.logGateway.warn(`stalled retry notice append failed: ${formatErrorMessage(error)}`);
    warning ??= ABORTED_PARTIAL_PERSISTENCE_WARNING;
  }
  return warning;
}

export function createChatSendLateReplyFinalizer(
  params: Omit<ChatSendReplyFinalizationParams, "emitFirstAssistantServerTiming"> & {
    settleCommittedMedia?: BoundCommittedMediaSettlement;
  },
) {
  const sourceIsCurrent = params.terminalEntry
    ? captureChatAbortRegistrationGuard([
        { runId: params.session.clientRunId, entry: params.terminalEntry },
      ])
    : () => true;
  return async ({
    runId: runtimeRunId,
    clientRunId: runId,
    payloads: initialPayloads,
    completion,
    isCurrent: isBatchCurrent,
  }: Pick<QueuedFollowupReplyBatch, "runId" | "payloads" | "completion"> & {
    clientRunId: string;
    isCurrent: () => boolean;
  }): Promise<ChatSendAgentReplyFinalization> => {
    let payloads = initialPayloads;
    const { context, session } = params;
    const isCurrent = () =>
      isBatchCurrent() && (runId !== session.clientRunId || sourceIsCurrent());
    const runFacts =
      completion.kind !== "progress" ? captureNotificationRunFacts(runtimeRunId) : undefined;
    const replied = payloads.some((payload) => {
      const metadata = getReplyPayloadMetadata(payload);
      return (
        metadata?.assistantTranscriptOwned === true || metadata?.assistantMessageIndex !== undefined
      );
    });
    const notificationRun =
      runFacts && replied ? { ...runFacts, replied: true as const } : runFacts;
    const broadcastParams = {
      terminalEntry: runId === session.clientRunId ? params.terminalEntry : undefined,
      context,
      runId,
      ...(notificationRun ? { notificationRun } : {}),
      sessionKey: session.sessionKey,
      agentId: session.agentId,
    };
    const terminal = completion.kind !== "progress";
    let publicationStarted = false;
    try {
      if (!terminal) {
        const queueNotices = payloads.filter((payload) =>
          isQueueStatusNotice(getReplyPayloadMetadata(payload)?.queueAdmissionNotice),
        );
        const stuck = queueNotices.some(
          (payload) => getReplyPayloadMetadata(payload)?.queueAdmissionNotice === "stuck",
        );
        if (queueNotices.length > 0) {
          const noticeResult = await finalizeChatSendAgentReplyPayloads({
            ...params,
            terminalEntry: broadcastParams.terminalEntry,
            emitFirstAssistantServerTiming: () => {},
            inputs: queueNotices.map((payload) => ({ kind: "raw", payload })),
            isCurrent,
            session: { ...session, clientRunId: runId },
            publishMessage: (message) => {
              publicationStarted = true;
              const text = typeof message?.text === "string" ? message.text : undefined;
              if (text && !stuck) {
                broadcastChatQueueNotice({ ...broadcastParams, text });
              }
              return false;
            },
          });
          payloads = payloads.filter(
            (payload) =>
              !isQueueStatusNotice(getReplyPayloadMetadata(payload)?.queueAdmissionNotice),
          );
          if (payloads.length === 0) {
            return noticeResult;
          }
        }
      }
      const result = await finalizeChatSendAgentReplyPayloads({
        ...params,
        terminalEntry: broadcastParams.terminalEntry,
        emitFirstAssistantServerTiming: () => {},
        inputs: payloads.map((payload) => ({ kind: "raw", payload })),
        isCurrent,
        session: { ...session, clientRunId: runId },
        suppressFinal: completion.kind === "failed" || completion.kind === "aborted",
        settleCommittedMedia: params.settleCommittedMedia,
        publishMessage: (message, deliveryAuthorized, releaseAuthority) => {
          publicationStarted = true;
          if (completion.kind === "progress") {
            const text = typeof message?.text === "string" ? message.text : undefined;
            if (text) {
              const run = context.chatRunState.getOrCreate(runId);
              run.releaseBufferAuthority?.();
              run.releaseBufferAuthority = releaseAuthority;
              broadcastChatDelta({
                ...broadcastParams,
                text,
                isCurrent: () =>
                  context.chatRunState.runs.get(runId) === run && deliveryAuthorized(),
              });
              return true;
            }
          } else {
            const run = context.chatRunState.runs.get(runId);
            const canvas = run?.bufferIsCurrent?.() === false ? [] : (run?.canvasBlocks ?? []);
            broadcastChatTerminal({
              ...broadcastParams,
              state: "final",
              message: appendChatCanvasBlocksToMessage(
                message ??
                  (canvas.length
                    ? { role: "assistant", content: [], timestamp: Date.now() }
                    : undefined),
                canvas,
              ),
              stopReason: completion.stopReason,
            });
          }
          return false;
        },
      });
      if (!isCurrent()) {
        return { kind: "dropped", reason: "no-visible-content" };
      }
      if (
        completion.kind === "failed" ||
        completion.kind === "aborted" ||
        (terminal && result.kind === "dropped")
      ) {
        const buffered = context.chatRunState.resolveBuffer(runId, { final: true });
        const run = context.chatRunState.runs.get(runId);
        const canvas = run?.bufferIsCurrent?.() === false ? [] : (run?.canvasBlocks ?? []);
        const canvasOnly =
          completion.kind === "completed" &&
          completion.allowCanvasOnly === true &&
          payloads.length === 0 &&
          canvas.length > 0 &&
          !(run?.rawBuffer ?? run?.buffer ?? "").trim();
        if (completion.kind === "failed" || completion.kind === "aborted") {
          context.chatRunState.flushPendingText(runId);
        }
        const stalled = readStalledRetryCompletion(completion);
        const waiting = Promise.withResolvers<undefined>();
        const save =
          completion.kind === "failed" && stalled
            ? saveStalledRetry({
                context,
                session,
                runId,
                stalled,
                notice: completion.error,
                partial: stalled.partialRejected ? undefined : buffered,
                onWaiting: () => waiting.resolve(undefined),
              })
            : undefined;
        void waiting.promise
          .then(() => save)
          .then((errorMessage) => {
            if (errorMessage) {
              broadcastChatError({
                ...broadcastParams,
                terminalEntry: undefined,
                errorMessage,
                stopReason: "aborted-partial-persistence-failed",
              });
            }
          })
          .catch((error: unknown) =>
            context.logGateway.warn(`stalled retry save failed: ${formatErrorMessage(error)}`),
          );
        const saveWarning = await Promise.race([save, waiting.promise]);
        if (!isCurrent()) {
          return { kind: "dropped", reason: "no-visible-content" };
        }
        publicationStarted = true;
        broadcastChatTerminal({
          ...broadcastParams,
          stopReason: completion.stopReason,
          ...(completion.kind === "failed"
            ? {
                state: "error",
                errorMessage: saveWarning ? `${completion.error} ${saveWarning}` : completion.error,
                errorKind: completion.errorKind,
              }
            : {
                state: completion.kind === "aborted" ? "aborted" : "final",
                ...(canvasOnly
                  ? {
                      message: appendChatCanvasBlocksToMessage(
                        { role: "assistant", content: [], timestamp: Date.now() },
                        canvas,
                      ),
                    }
                  : completion.kind === "aborted" && buffered.text && !buffered.suppress
                    ? {
                        message: projectChatTerminalMessage({
                          runId,
                          text: buffered.text,
                          displayText: buffered.displayText,
                          timestamp: Date.now(),
                          canvasBlocks: canvas,
                        }),
                      }
                    : {}),
              }),
        });
      }
      return terminal
        ? {
            kind: "delivered",
            hasSourceReplyTranscriptMirror:
              result.kind === "delivered" && result.hasSourceReplyTranscriptMirror,
          }
        : result;
    } catch (error) {
      if (terminal && !publicationStarted && isCurrent()) {
        context.chatRunState.flushPendingText(runId);
        broadcastChatTerminal({
          ...broadcastParams,
          state: "error",
          errorMessage: formatErrorMessage(error),
        });
      }
      throw error;
    } finally {
      if (terminal) {
        context.removeChatRun(runtimeRunId, runId, session.sessionKey);
        if (isCurrent()) {
          context.chatRunState.clearRun(runId);
          context.agentRunSeq.delete(runId);
        }
        context.agentRunSeq.delete(runtimeRunId);
      }
    }
  };
}

async function finalizeChatSendAgentReplyPayloads(
  params: ChatSendReplyFinalizationParams & {
    inputs: readonly ReplyDispatchOperation[];
    suppressFinal?: boolean;
    publishMessage?: (
      message: Record<string, unknown> | undefined,
      deliveryAuthorized: () => boolean,
      releaseAuthority: () => void,
    ) => boolean;
    isCurrent?: () => boolean;
    settleCommittedMedia?: BoundCommittedMediaSettlement;
  },
): Promise<ChatSendAgentReplyFinalization> {
  const { context, emitFirstAssistantServerTiming, session } = params;
  const { agentId, backingSessionId, clientRunId, sessionKey, sessionLoadOptions } = session;
  let hasRuntimeOwnedReply = false;
  const inputs = params.inputs.flatMap((input) => {
    const payload = readChatSendReplyPayload(input);
    const metadata = getReplyPayloadMetadata(payload);
    if (
      (metadata?.assistantMessageIndex === undefined && !metadata?.assistantTranscriptOwned) ||
      metadata?.sessionWriterDeliveryAuthority ||
      isSourceReplyTranscriptMirrorPayload(payload) ||
      isHostNoticePayload(payload)
    ) {
      return [input];
    }
    hasRuntimeOwnedReply = true;
    return replaceChatSendReplyPayload(
      input,
      copyReplyPayloadMetadata(payload, { ...payload, text: metadata?.responseUsageLine }),
    );
  });
  const agentRunReplyPayloads = inputs.map(readChatSendReplyPayload);
  if (agentRunReplyPayloads.length === 0) {
    return { kind: "dropped", reason: "no-visible-content" };
  }
  const { deliveryAuthorized, authorizeDelivery, captureMediaScope, release } =
    await createChatSendReplyFinalizationAuthority(params, agentRunReplyPayloads);
  let authorityTransferred = false;
  try {
    const hasSourceReplyTranscriptMirror = agentRunReplyPayloads.some(
      isSourceReplyTranscriptMirrorPayload,
    );
    const mediaScope = await captureMediaScope();
    if (!mediaScope) {
      return { kind: "dropped", reason: "no-visible-content" };
    }
    const { storePath: latestStorePath, entry: latestEntry } =
      await loadGatewaySessionEntryReadOnlyInWorker({
        cfg: context.getRuntimeConfig(),
        key: sessionKey,
        ...sessionLoadOptions,
        projection: [],
      });
    const sessionId = latestEntry?.sessionId ?? backingSessionId ?? clientRunId;
    const sourceReplyScope = assistantTranscriptScope({
      sessionId,
      sessionKey,
      storePath: latestStorePath,
      agentId,
    });
    const committedSourceContent = await Promise.all(
      agentRunReplyPayloads.map(async (payload) =>
        sourceReplyScope
          ? readCommittedSourceReplyContent({
              scope: sourceReplyScope,
              payload,
              abortSignal: params.abortSignal,
              assertCurrent: mediaScope.assertCurrent,
            })
          : undefined,
      ),
    );
    mediaScope.assertCurrent();
    const hasCommittedSourceReply = committedSourceContent.some(Boolean);
    const sourceReplyContentStates = await withPreparedWebchatReplyMedia(
      {
        scope: mediaScope,
        storePath: latestStorePath,
        inputs: inputs.filter((_, index) => !committedSourceContent[index]),
        abortSignal: params.abortSignal,
        includeSensitiveMedia: false,
        logGateway: context.logGateway,
      },
      async ({ payloads: normalizedPayloads, inputsByIndex, buildContent }) => {
        const contentStates: SourceReplyContentState[] = [];
        let preparedIndex = 0;
        for (const [replyIndex] of agentRunReplyPayloads.entries()) {
          const committedContent = committedSourceContent[replyIndex];
          if (committedContent) {
            contentStates[replyIndex] = {
              broadcastContent: [],
              persistedContent: committedContent,
              hasManagedOutgoingContent: hasManagedOutgoingAssistantContent(committedContent),
              backedManagedOutgoingContent: true,
            };
            continue;
          }
          const inputIndex = preparedIndex++;
          const finalPayload = normalizedPayloads[inputIndex];
          if (!finalPayload) {
            continue;
          }
          const {
            persistedAssistantContent: persistedContent,
            broadcastContent: replyBroadcastContent,
            mediaBySource,
            deliveryCaptionEdited,
            deliveryCaptionEdit,
          } = await buildContent(inputsByIndex[inputIndex] ?? []);
          const state: SourceReplyContentState = {
            broadcastContent: replyBroadcastContent ?? [],
            persistedContent: persistedContent ?? [],
            ...(mediaBySource ? { mediaBySource } : {}),
            ...(deliveryCaptionEdited ? { deliveryCaptionEdited } : {}),
            ...(deliveryCaptionEdit ? { deliveryCaptionEdit } : {}),
            hasManagedOutgoingContent: hasManagedOutgoingAssistantContent(persistedContent),
            backedManagedOutgoingContent: false,
          };
          contentStates[replyIndex] = state;
        }
        return contentStates;
      },
    );

    if (
      !sourceReplyContentStates.some((state) => state.broadcastContent.length) &&
      !hasCommittedSourceReply &&
      !hasRuntimeOwnedReply
    ) {
      return { kind: "dropped", reason: "no-visible-content" };
    }

    const sourceReplyPersistenceRequests: SourceReplyTranscriptRewrite[] = [];
    const sourceReplyMirrorCandidates: SourceReplyTranscriptMirror[] = [];
    for (const [replyIndex, sourceReplyPayload] of agentRunReplyPayloads.entries()) {
      const state = sourceReplyContentStates[replyIndex];
      if (!state) {
        continue;
      }
      const mirrorMetadata =
        getReplyPayloadMetadata(sourceReplyPayload)?.sourceReplyTranscriptMirror;
      const mirrorIdempotencyKey = mirrorMetadata?.idempotencyKey;
      if (
        typeof mirrorIdempotencyKey !== "string" ||
        mirrorIdempotencyKey.trim().length === 0 ||
        !mirrorMetadata
      ) {
        continue;
      }
      const candidate = {
        idempotencyKey: mirrorIdempotencyKey,
        metadata: mirrorMetadata,
      };
      sourceReplyMirrorCandidates.push(candidate);
      if (
        !state.backedManagedOutgoingContent &&
        hasAssistantDisplayMediaContent(state.persistedContent)
      ) {
        if (!state.hasManagedOutgoingContent) {
          state.backedManagedOutgoingContent = true;
        }
        sourceReplyPersistenceRequests.push({ ...candidate, state });
      }
    }

    if (!authorizeDelivery("transcript finalization")) {
      return { kind: "dropped", reason: "no-visible-content" };
    }
    if (sourceReplyScope && sourceReplyPersistenceRequests.length > 0) {
      const rewritten = await rewriteSourceReplyTranscriptMirrors({
        candidates: sourceReplyMirrorCandidates,
        requests: sourceReplyPersistenceRequests,
        scope: sourceReplyScope,
      });
      if (rewritten.length > 0) {
        for (const target of rewritten) {
          const state = target.request.state;
          if (state.hasManagedOutgoingContent) {
            await attachManagedOutgoingMediaToMessage({
              messageId: target.messageId,
              blocks: state.persistedContent,
            });
          }
          state.backedManagedOutgoingContent = true;
        }
        await publishAssistantTranscriptRewrite({
          scope: sourceReplyScope,
          rewritten,
        });
      }
    }
    const settleCommittedMedia = params.settleCommittedMedia;
    if (sourceReplyScope && settleCommittedMedia) {
      for (const [replyIndex, payload] of agentRunReplyPayloads.entries()) {
        const state = sourceReplyContentStates[replyIndex];
        const messageId =
          getReplyPayloadMetadata(payload)?.assistantTranscriptSource?.committedMessageId;
        if (
          !state ||
          state.backedManagedOutgoingContent ||
          !messageId ||
          !hasAssistantDisplayMediaContent(state.persistedContent)
        ) {
          continue;
        }
        const settled = await settleCommittedMedia({
          messageId,
          content: state.persistedContent,
          mediaBySource: state.mediaBySource,
          deliveryCaptionEdited: state.deliveryCaptionEdited,
          deliveryCaptionEdit: state.deliveryCaptionEdit,
          responsePrefix: getReplyPayloadMetadata(payload)?.responsePrefix,
          responseUsageLine: getReplyPayloadMetadata(payload)?.responseUsageLine,
          mediaUrls: [
            ...(payload.mediaUrls ?? []),
            ...(payload.mediaUrl && !payload.mediaUrls?.includes(payload.mediaUrl)
              ? [payload.mediaUrl]
              : []),
          ],
          scope: sourceReplyScope,
          assertCurrent: mediaScope.assertCurrent,
          abortSignal: params.abortSignal,
          attachBlocks: state.hasManagedOutgoingContent ? state.persistedContent : undefined,
        }).catch((error: unknown) => {
          context.logGateway.warn(
            `webchat queued assistant media rewrite failed: ${formatErrorMessage(error)}`,
          );
          return null;
        });
        if (settled) {
          state.broadcastContent = settled.displayContent;
          state.backedManagedOutgoingContent = true;
        } else {
          context.logGateway.warn(
            "webchat queued assistant media rewrite skipped: committed occurrence unavailable",
          );
        }
      }
    }
    const sourceReplyContent = sourceReplyContentStates.flatMap((state) => {
      if (state.hasManagedOutgoingContent && !state.backedManagedOutgoingContent) {
        return (
          stripManagedOutgoingAssistantContentBlocks(state.broadcastContent) ?? [
            { type: "text", text: "Media reply could not be displayed." },
          ]
        );
      }
      return state.broadcastContent;
    });
    const sourceReplyText = extractAssistantDisplayText(sourceReplyContent);
    const message = sourceReplyContent.length
      ? {
          role: "assistant",
          content: sourceReplyContent,
          ...(sourceReplyText ? { text: sourceReplyText } : {}),
          timestamp: Date.now(),
          stopReason: "stop",
          usage: { input: 0, output: 0, totalTokens: 0 },
        }
      : undefined;
    if (!params.suppressFinal) {
      if (!authorizeDelivery("broadcast")) {
        return { kind: "dropped", reason: "no-visible-content" };
      }
      if (hasVisibleAssistantFinalMessage(message)) {
        emitFirstAssistantServerTiming();
      }
      if (params.publishMessage) {
        authorityTransferred = params.publishMessage(message, deliveryAuthorized, release);
      } else if (message) {
        broadcastChatFinal({
          terminalEntry: params.terminalEntry,
          context,
          runId: clientRunId,
          sessionKey,
          agentId,
          message,
        });
      }
    }
    return { kind: "delivered", hasSourceReplyTranscriptMirror };
  } catch (error) {
    if (!authorizeDelivery("reply finalization")) {
      return { kind: "dropped", reason: "no-visible-content" };
    }
    throw error;
  } finally {
    if (!authorityTransferred) {
      release();
    }
  }
}

export async function finalizeChatSendSourceReplies(
  params: ChatSendReplyFinalizationParams & {
    deliveredReplies: readonly DeliveredChatSendReply[];
    hasReturnedAgentErrorPayloads: boolean;
    suppressFinal?: boolean;
  },
): Promise<boolean> {
  const result = await finalizeChatSendAgentReplyPayloads({
    ...params,
    inputs: selectChatSendAgentReplyInputs(params),
  });
  return result.kind === "delivered" && result.hasSourceReplyTranscriptMirror;
}

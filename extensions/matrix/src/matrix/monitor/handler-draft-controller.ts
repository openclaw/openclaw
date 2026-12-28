import {
  createChannelProgressDraftCompositor,
  createLivePreviewLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import type {
  ReplyDispatchRuntimeInfo,
  GetReplyOptions,
  ReplyPayload,
} from "openclaw/plugin-sdk/reply-runtime";
import type { CoreConfig, MatrixConfig, MatrixStreamingMode, ReplyToMode } from "../../types.js";
import type { MatrixClient } from "../sdk.js";
import { onMatrixMessageBoundary } from "../tool-progress-boundary.js";
import { formatMatrixToolProgressMarkdownCode } from "./handler-helpers.js";
import {
  loadMatrixDraftStream,
  loadMatrixSendModule,
  type MatrixDraftStreamHandle,
} from "./handler-runtime.js";
import { createMatrixToolGroups } from "./handler-tool-groups.js";

export type MatrixReplyDispatchInfo = ReplyDispatchRuntimeInfo & {
  blockSourceRange?: readonly [start: number, end: number];
};

export async function createMatrixDraftController(params: {
  groupDirectToolProgress?: boolean;
  streaming: MatrixStreamingMode;
  previewToolProgressEnabled: boolean;
  replyToMode: ReplyToMode;
  messageId: string;
  threadTarget?: string;
  accountConfig?: MatrixConfig;
  cfg: CoreConfig;
  accountId: string;
  roomId: string;
  client: MatrixClient;
  logVerboseMessage: (message: string) => void;
}) {
  const {
    streaming,
    previewToolProgressEnabled,
    replyToMode,
    messageId,
    threadTarget,
    accountConfig,
    cfg,
    accountId,
    roomId,
    client,
    logVerboseMessage,
  } = params;
  const draftStreamingEnabled = streaming !== "off";
  const quietDraftStreaming = streaming === "quiet" || streaming === "progress";
  const progressDraftStreaming = streaming === "progress";
  const draftReplyToId = replyToMode !== "off" && !threadTarget ? messageId : undefined;
  const draftStream: MatrixDraftStreamHandle | undefined = draftStreamingEnabled
    ? await loadMatrixDraftStream().then(({ createMatrixDraftStream }) =>
        createMatrixDraftStream({
          roomId,
          client,
          cfg,
          mode: quietDraftStreaming ? "quiet" : "partial",
          threadId: threadTarget,
          replyToId: draftReplyToId,
          preserveReplyId: replyToMode === "all",
          accountId,
          log: logVerboseMessage,
        }),
      )
    : undefined;
  const createGroups = () =>
    createMatrixToolGroups(async (text, eventId, allowFreshNotice = true) => {
      const api = await loadMatrixSendModule();
      const options = {
        client,
        cfg,
        accountId,
        threadId: threadTarget,
        msgtype: "m.notice" as const,
        includeMentions: false,
        groupedToolProgress: true,
      };
      try {
        if (eventId) {
          try {
            if (await api.editMessageMatrix(roomId, eventId, text, options)) {
              return eventId;
            }
            logVerboseMessage(
              `matrix: grouped tool progress edit rejected for ${eventId}; posting a fresh notice`,
            );
          } catch (err) {
            logVerboseMessage(
              `matrix: grouped tool progress edit failed for ${eventId}: ${String(err)}`,
            );
          }
          if (!allowFreshNotice) {
            return undefined;
          }
        } else if (!allowFreshNotice) {
          return undefined;
        }
        const sentMessageId = (
          await api.sendSingleTextMessageMatrix(roomId, text, {
            ...options,
            replyToId: draftReplyToId,
          })
        ).messageId;
        if (eventId && typeof client.redactEvent === "function") {
          await client.redactEvent(roomId, eventId).catch((err: unknown) => {
            logVerboseMessage(
              `matrix: failed redacting stale grouped tool notice ${eventId}: ${String(err)}`,
            );
          });
        }
        return sentMessageId;
      } catch (err) {
        logVerboseMessage(`matrix: grouped tool progress delivery failed: ${String(err)}`);
        return undefined;
      }
    });
  const toolGroups = params.groupDirectToolProgress && draftStream ? createGroups() : undefined;
  const registerGroupBoundary = (groups: ReturnType<typeof createGroups>) =>
    onMatrixMessageBoundary(roomId, accountId, threadTarget, groups.boundary);
  const removeBoundaryListener = toolGroups && registerGroupBoundary(toolGroups);
  const finishToolGroups = () => {
    removeBoundaryListener?.();
    toolGroups?.clear();
  };
  const createQueuedToolProgress: GetReplyOptions["createQueuedToolProgress"] = toolGroups
    ? () => {
        const groups = createGroups();
        const unregister = registerGroupBoundary(groups);
        return {
          acquireSourceReplySendSlot: groups.acquireSourceReplySendSlot,
          isFinalDelivered: groups.isFinalDelivered,
          render: async (payload) => {
            const release = await groups.acquireSendSlot();
            try {
              const result = await groups.render(payload);
              if (!result) {
                groups.boundary();
                return undefined;
              }
              return result === "suppressed" ? result : "delivered";
            } finally {
              release();
            }
          },
          close: () => {
            unregister();
            groups.clear();
          },
        };
      }
    : undefined;
  const shouldSuppressDefaultToolProgressMessages =
    Boolean(draftStream) && (previewToolProgressEnabled || progressDraftStreaming);
  let currentDraftMessageGeneration = 0;
  let currentDraftBlockOffset = 0;
  let latestDraftFullText = "";
  let currentDraftReplyToId = draftReplyToId;
  const progressConfigEntry = accountConfig ?? cfg.channels?.matrix;
  const progressSeed = `${accountId}:${roomId}`;
  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: progressConfigEntry,
    mode: streaming === "quiet" ? "partial" : streaming,
    active: Boolean(draftStream),
    seed: progressSeed,
    formatLine: formatMatrixToolProgressMarkdownCode,
    update: async (text, options) => {
      const previewText = text.replace(/^• /gmu, "- ");
      if (!draftStream) {
        return false;
      }
      draftStream.update(previewText);
      if (options?.flush) {
        await draftStream.flush();
      }
      return Boolean(draftStream.eventId());
    },
    deleteCurrent: () => draftStream?.deleteCurrentMessage(),
  });
  const previewLifecycle = createLivePreviewLifecycle<ReplyPayload, string>({
    draft: draftStream
      ? {
          flush: draftStream.flush,
          id: draftStream.eventId,
          seal: draftStream.seal,
          discardPending: draftStream.discardPending,
          clear: draftStream.clear,
        }
      : undefined,
    cleanupUndelivered: true,
    onFinalStarted: () => progressDraft.markFinalReplyStarted(),
    onFinalDelivered: () => progressDraft.markFinalReplyDelivered(),
    onCleanupFailure: (err) =>
      logVerboseMessage(`matrix draft preview cleanup failed: ${String(err)}`),
  });

  const buildPreviewToolProgressReplyOptions = (): Partial<GetReplyOptions> => {
    if (!shouldSuppressDefaultToolProgressMessages) {
      return {};
    }
    return {
      suppressDefaultToolProgressMessages: true,
      allowProgressCallbacksWhenSourceDeliverySuppressed: true,
      progressPreambleEnabled: true,
      commentaryProgressEnabled: progressDraft.commentaryProgressEnabled,
      onToolStart: progressDraft.pushToolEvent,
      onItemEvent: progressDraft.pushItemEvent,
      onPlanUpdate: async (payload) => {
        if (payload.phase !== "update") {
          return false;
        }
        return await progressDraft.pushPlanProgress(payload.steps, {
          explanation: payload.explanation,
          explanationFormat: payload.explanationFormat,
        });
      },
      onApprovalEvent: (payload) => progressDraft.pushApprovalEvent(payload),
    };
  };

  const updateDraftFromLatestFullText = () => {
    const blockText = latestDraftFullText.slice(currentDraftBlockOffset);
    if (blockText) {
      draftStream?.update(blockText);
    }
  };

  const captureDraftBlockBoundary = (
    text: string | undefined,
    info: Pick<MatrixReplyDispatchInfo, "assistantMessageIndex" | "blockSourceRange">,
  ) => ({
    messageGeneration: info.assistantMessageIndex ?? currentDraftMessageGeneration,
    previewMessageGeneration: currentDraftMessageGeneration,
    previewEndOffset: latestDraftFullText.length,
    endOffset: info.blockSourceRange?.[1] ?? currentDraftBlockOffset + (text?.length ?? 0),
  });

  const advanceDraftBlockBoundary = (boundary: ReturnType<typeof captureDraftBlockBoundary>) => {
    if (boundary.messageGeneration === currentDraftMessageGeneration) {
      currentDraftBlockOffset = Math.max(currentDraftBlockOffset, boundary.endOffset);
    }
  };

  const resetDraftBlockOffsets = () => {
    currentDraftMessageGeneration += 1;
    currentDraftBlockOffset = 0;
    latestDraftFullText = "";
  };

  const resetDraftDeliveryState = async () => {
    await draftStream?.discardPending();
    draftStream?.reset();
    previewLifecycle.reset();
    currentDraftMessageGeneration = 0;
    currentDraftBlockOffset = 0;
    latestDraftFullText = "";
    currentDraftReplyToId = draftReplyToId;
    progressDraft.beginNewTurn({ force: true });
  };

  return {
    draftStream,
    previewLifecycle,
    toolGroups,
    createQueuedToolProgress,
    finishToolGroups,
    cancelProgressDraft: () => progressDraft.cancel(),
    buildPreviewToolProgressReplyOptions,
    captureDraftBlockBoundary,
    advanceDraftBlockBoundary,
    resetDraftBlockOffsets,
    beginAssistantMessage: () => progressDraft.beginAssistantMessage(),
    resetDraftDeliveryState,
    updateDraftFromLatestFullText,
    beginDraftGeneration: () => {
      previewLifecycle.reset();
      progressDraft.beginNewTurn({ force: true });
    },
    currentReplyToId: () => currentDraftReplyToId,
    resetReplyToIdForNextBlock: () => {
      currentDraftReplyToId = replyToMode === "all" ? draftReplyToId : undefined;
    },
    onPartialReply: (text: string) => {
      if (progressDraftStreaming) {
        return false;
      }
      latestDraftFullText = text;
      if (text.trim()) {
        progressDraft.resetActivity({ suppressed: true });
      }
      updateDraftFromLatestFullText();
      return false;
    },
  };
}

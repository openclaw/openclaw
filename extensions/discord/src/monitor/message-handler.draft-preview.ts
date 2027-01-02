import { AsyncLocalStorage } from "node:async_hooks";
import { EmbeddedBlockChunker } from "openclaw/plugin-sdk/agent-runtime";
import {
  type ChannelProgressDraftLine,
  createChannelProgressDraftCompositor,
  createLivePreviewLifecycle,
  resolveChannelPreviewStreamMode,
  resolveChannelDraftStreamingChunking,
  resolveChannelStreamingBlockEnabled,
  resolveChannelStreamingPreviewCommandText,
  resolveChannelStreamingProgressNarration,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import {
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import type { ReplyDispatchRuntimeInfo } from "openclaw/plugin-sdk/reply-runtime";
import {
  stripInlineDirectiveTagsForDelivery,
  stripReasoningTagsFromText,
} from "openclaw/plugin-sdk/text-chunking";
import { createDiscordDraftStream } from "../draft-stream.js";
import type { RequestClient } from "../internal/discord.js";
import {
  captureDiscordRequestAuthority,
  withDiscordRequestAuthority,
} from "../internal/request-authority.js";
import { DISCORD_TEXT_CHUNK_LIMIT } from "../outbound-payload.js";

type DraftReplyReference = {
  peek: () => string | undefined;
};

type DiscordConfig = NonNullable<OpenClawConfig["channels"]>["discord"];

export function createDiscordDraftPreviewController(params: {
  cfg: OpenClawConfig;
  discordConfig: DiscordConfig;
  accountId: string;
  abortSignal?: AbortSignal;
  sourceRepliesAreToolOnly: boolean;
  groupThread?: boolean;
  isRoomEvent?: boolean;
  textLimit: number;
  deliveryRest: RequestClient;
  deliverChannelId: string;
  replyReference: DraftReplyReference;
  log: (message: string) => void;
}) {
  const runInChannelScope = AsyncLocalStorage.snapshot();
  const assertChannelAuthority = captureDiscordRequestAuthority();
  const discordStreamMode = resolveChannelPreviewStreamMode(params.discordConfig, "progress");
  const hookRunner = getGlobalHookRunner();
  const allowProviderPreview =
    !params.groupThread &&
    !params.isRoomEvent &&
    !(
      (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
      (hookRunner?.hasHooks("message_sending") ?? false)
    );
  const draftMaxChars = Math.min(params.textLimit, 2000);
  const canStreamProgressDraftForToolOnlySource =
    params.sourceRepliesAreToolOnly && discordStreamMode === "progress";
  const previewAvailable =
    allowProviderPreview &&
    (!params.sourceRepliesAreToolOnly || canStreamProgressDraftForToolOnlySource) &&
    discordStreamMode !== "off";
  const accountBlockStreamingEnabled = resolveChannelStreamingBlockEnabled(params.discordConfig, {
    previewAvailable,
    blockStreamingDefault: params.cfg.agents?.defaults?.blockStreamingDefault,
  });
  const canStreamDraft = previewAvailable && !accountBlockStreamingEnabled;
  let currentChannelId = params.deliverChannelId;
  const createDraftStream = () =>
    createDiscordDraftStream({
      rest: params.deliveryRest,
      channelId: currentChannelId,
      maxChars: draftMaxChars,
      replyToMessageId: () => params.replyReference.peek(),
      minInitialChars: discordStreamMode === "progress" ? 0 : 30,
      suppressEmbeds: params.discordConfig?.suppressEmbeds ?? true,
      throttleMs: 1200,
      log: params.log,
      warn: params.log,
    });
  let draftStream = canStreamDraft ? createDraftStream() : undefined;
  const draftChunking =
    draftStream && discordStreamMode === "block"
      ? resolveChannelDraftStreamingChunking(params.cfg, "discord", params.accountId, {
          fallbackLimit: DISCORD_TEXT_CHUNK_LIMIT,
        })
      : undefined;
  const draftChunker = draftChunking ? new EmbeddedBlockChunker(draftChunking) : undefined;
  let lastPartialText = "";
  let draftText = "";
  let hasStreamedAssistantText = false;
  let progressNarratorLifecycle: { beginTurn: () => void; stopTurn: () => void } | undefined;
  const narrationProgressEnabled =
    Boolean(draftStream) &&
    discordStreamMode === "progress" &&
    resolveChannelStreamingProgressNarration(params.discordConfig);
  const narrationHideCommandText =
    narrationProgressEnabled &&
    resolveChannelStreamingPreviewCommandText(params.discordConfig) === "status";
  const progressSeed = `${params.accountId}:${params.deliverChannelId}`;
  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: params.discordConfig,
    mode: discordStreamMode,
    active: Boolean(draftStream),
    seed: progressSeed,
    reasoningLinePrefix: "🧠 ",
    commentaryLinePrefix: "💬 ",
    toolIcons: true,
    commentaryItalics: false,
    update: async (previewText, options) => {
      if (!draftStream) {
        return false;
      }
      lastPartialText = previewText;
      draftText = previewText;
      draftChunker?.reset();
      draftStream.update(previewText, { complete: true });
      if (options?.flush) {
        await draftStream.flush();
      }
      return Boolean(draftStream.messageId());
    },
    deleteCurrent: async () => {
      lastPartialText = "";
      draftText = "";
      hasStreamedAssistantText = false;
      await draftStream?.deleteCurrentMessage();
    },
    isEmptyLine: isEmptyDiscordProgressLine,
    shouldStartNow: shouldStartDiscordProgressDraftNow,
  });

  const freezeProgress = () => {
    progressDraft.markFinalReplyStarted();
    progressNarratorLifecycle?.stopTurn();
  };
  const flush = async () => {
    if (!draftStream) {
      return;
    }
    if (draftChunker?.hasBuffered()) {
      draftChunker.drain({
        force: true,
        emit: (chunk, metadata) => {
          draftText += metadata?.sourceText ?? chunk;
        },
      });
      draftChunker.reset();
      if (draftText) {
        draftStream.update(draftText);
      }
    }
    await draftStream.flush();
  };
  const lifecycle = createLivePreviewLifecycle<ReplyPayload, string>({
    draft: draftStream
      ? {
          flush,
          id: () => draftStream?.messageId(),
          seal: async () => {
            await draftStream?.seal();
          },
          discardPending: async () => {
            await draftStream?.discardPending();
          },
          clear: async () => await draftStream?.clear(),
        }
      : undefined,
    retainOnError: true,
    cleanupUndelivered: true,
    onFinalStarted: freezeProgress,
    onFinalDelivered: () => {
      progressDraft.markFinalReplyDelivered();
    },
    onCleanupFailure: (err) => params.log(`discord: draft cleanup failed: ${String(err)}`),
  });

  const resetProgressState = () => {
    lastPartialText = "";
    draftText = "";
    hasStreamedAssistantText = false;
    draftChunker?.reset();
  };

  const beginNewProgressTurn = (options?: { force?: boolean }) => {
    const beganNewTurn = progressDraft.beginNewTurn(options);
    if (beganNewTurn) {
      if (!draftStream && canStreamDraft) {
        draftStream = createDraftStream();
      }
      lifecycle.reset();
      progressNarratorLifecycle?.beginTurn();
    } else {
      progressDraft.beginAssistantMessage();
    }
    if (discordStreamMode === "progress") {
      if (beganNewTurn) {
        draftStream?.forceNewMessage("discard");
      }
    } else {
      if (discordStreamMode === "block" && hasStreamedAssistantText) {
        params.log("discord: calling forceNewMessage() for draft stream");
        draftStream?.forceNewMessage();
      }
      resetProgressState();
    }
    return beganNewTurn;
  };

  return {
    get draftStream() {
      return draftStream;
    },
    lifecycle,
    narrationProgressEnabled,
    narrationHideCommandText,
    commentaryProgressEnabled: progressDraft.commentaryProgressEnabled,
    suppressDefaultToolProgressMessages: progressDraft.suppressDefaultToolProgressMessages,
    get isProgressMode() {
      return discordStreamMode === "progress";
    },
    get isProgressDraftVisible() {
      return progressDraft.isVisible;
    },
    setProgressNarratorLifecycle(narratorLifecycle: {
      beginTurn: () => void;
      stopTurn: () => void;
    }) {
      progressNarratorLifecycle = narratorLifecycle;
    },
    freezeProgress,
    async adoptProgressDraft(payload: ReplyPayload, info: ReplyDispatchRuntimeInfo) {
      const stream = draftStream;
      const adopt = info.adoptProgressDraft;
      if (
        !stream ||
        discordStreamMode !== "progress" ||
        !adopt ||
        info.kind !== "final" ||
        payload.isError ||
        payload.isCommentary ||
        payload.isReasoning ||
        resolveSendableOutboundReplyParts(payload).hasMedia ||
        payload.interactive !== undefined ||
        payload.presentation !== undefined ||
        payload.channelData !== undefined ||
        lifecycle.previewFinalized
      ) {
        return false;
      }
      const snapshot = progressDraft.getSnapshot();
      const text = progressDraft.getText().trimEnd();
      if (
        !text ||
        (!progressDraft.hasStatusHeadline &&
          !progressDraft.hasPlanProgress &&
          !snapshot.lines.length)
      ) {
        return false;
      }
      const assertCurrent = () => {
        params.abortSignal?.throwIfAborted();
        info.assertPlatformSendAuthorized?.();
      };
      freezeProgress();
      await withDiscordRequestAuthority(assertCurrent, async () => {
        await info.onPlatformSendDispatch?.();
        assertCurrent();
        stream.update(text, { complete: true });
        await stream.flush();
        assertCurrent();
      });
      if (
        !stream.messageId() ||
        stream.isStopped() ||
        stream.lastDeliveredText() !== text ||
        draftStream !== stream
      ) {
        return false;
      }
      assertCurrent();
      const retainedEntry = params.discordConfig;
      const retainedLog = params.log;
      let retired = false;
      const assertRetainedCurrent = () => {
        assertChannelAuthority?.();
        if (retired) {
          throw new Error("Discord retained progress ended. Start a new turn to retry.");
        }
      };
      const retainedCompositor = createChannelProgressDraftCompositor({
        preparedItems: true,
        entry: retainedEntry,
        mode: "progress",
        active: true,
        seed: progressSeed,
        reasoningGate: false,
        toolIcons: true,
        initialSnapshot: snapshot,
        update: async (retainedText, options) => {
          if (retired) {
            return false;
          }
          stream.update(retainedText, { complete: true, assertCurrent: assertRetainedCurrent });
          if (options.flush) {
            await stream.flush();
          }
          return stream.lastDeliveredText() === retainedText;
        },
      });
      let queue: Promise<unknown> = Promise.resolve();
      const enqueue = (work: () => Promise<unknown>) => {
        queue = runInChannelScope(() =>
          queue.then(work).catch((error: unknown) => {
            retainedLog("discord: retained progress failed (" + String(error) + ")");
          }),
        );
      };
      let started = false;
      if (
        !adopt({
          push: (item) =>
            enqueue(async () => {
              if (retired) {
                return;
              }
              if (!started) {
                started = true;
                await retainedCompositor.start();
              }
              await retainedCompositor.pushItemEvent(item);
            }),
          fail: (failureText) =>
            enqueue(async () => {
              retainedCompositor.markFinalReplyStarted();
              if (failureText !== undefined) {
                stream.update(failureText, {
                  complete: true,
                  assertCurrent: assertRetainedCurrent,
                });
              }
              await stream.flush();
              await stream.stop();
              retired = true;
            }),
          retire: () => {
            if (retired) {
              return;
            }
            retired = true;
            retainedCompositor.markFinalReplyStarted();
            enqueue(() =>
              withDiscordRequestAuthority(assertChannelAuthority, async () => {
                await stream.clear();
                await stream.cleanupPendingMessages();
              }),
            );
          },
        })
      ) {
        return false;
      }
      lifecycle.retainPreview();
      draftStream = undefined;
      resetProgressState();
      return true;
    },
    async retarget(channelId: string) {
      await draftStream?.retarget(channelId);
      currentChannelId = channelId;
    },
    async finalizeProgressDraft() {
      if (!draftStream || discordStreamMode !== "progress") {
        return false;
      }
      const progressText = lastPartialText.trimEnd();
      if (!progressText) {
        return false;
      }
      lifecycle.retainPreview();
      draftStream.update(progressText);
      await draftStream.stop();
      return Boolean(draftStream.messageId());
    },
    disableBlockStreamingForDraft: draftStream ? true : undefined,
    canStreamDraft,
    pushToolEvent: progressDraft.pushToolEvent,
    pushItemEvent: progressDraft.pushItemEvent.bind(progressDraft),
    pushApprovalEvent: progressDraft.pushApprovalEvent.bind(progressDraft),
    pushPlanProgress: progressDraft.pushPlanProgress.bind(progressDraft),
    pushReasoningProgress: progressDraft.pushReasoningProgress.bind(progressDraft),
    pushNarrationProgress: progressDraft.pushNarrationProgress.bind(progressDraft),
    async updateFromPartial(text?: string, replace = false) {
      const stream = draftStream;
      if (!stream || discordStreamMode === "progress" || (!text && !replace)) {
        return;
      }
      const cleaned = stripInlineDirectiveTagsForDelivery(
        stripReasoningTagsFromText(text ?? "", { mode: "strict", trim: "both" }),
      ).text;
      if (replace) {
        resetProgressState();
      }
      if (!cleaned || cleaned.startsWith("Reasoning:\n")) {
        if (replace) {
          await stream.deleteCurrentMessage();
        }
        return;
      }
      if (cleaned === lastPartialText) {
        return;
      }
      progressDraft.resetActivity({ suppressed: true });
      hasStreamedAssistantText = true;
      if (discordStreamMode === "partial") {
        if (
          lastPartialText &&
          lastPartialText.startsWith(cleaned) &&
          cleaned.length < lastPartialText.length
        ) {
          return;
        }
        lastPartialText = cleaned;
        stream.update(cleaned);
        return;
      }

      let delta = cleaned;
      if (cleaned.startsWith(lastPartialText)) {
        delta = cleaned.slice(lastPartialText.length);
      } else {
        draftChunker?.reset();
        draftText = "";
      }
      lastPartialText = cleaned;
      if (!delta) {
        return;
      }
      if (!draftChunker) {
        draftText = cleaned;
        stream.update(draftText);
        return;
      }
      draftChunker.append(delta);
      draftChunker.drain({
        force: false,
        mutablePreview: true,
        emit: (chunk, metadata) => {
          draftText += metadata?.sourceText ?? chunk;
          stream.update(draftText);
        },
      });
    },
    handleAssistantMessageBoundary() {
      return beginNewProgressTurn();
    },
    resetReasoningProgress: progressDraft.resetReasoningProgress,
    handleQueuedFollowupAdmitted() {
      return beginNewProgressTurn({ force: true });
    },
    flush,
    async cleanup({ failed = false }: { failed?: boolean } = {}) {
      try {
        progressNarratorLifecycle?.stopTurn();
        progressDraft.cancel();
        await lifecycle.cleanup({ failed });
        await draftStream?.cleanupPendingMessages();
      } catch (err) {
        params.log(`discord: draft cleanup failed: ${String(err)}`);
      }
    },
  };
}

function isEmptyDiscordProgressLine(line: string | ChannelProgressDraftLine | undefined): boolean {
  if (!line || typeof line === "string") {
    return false;
  }
  return line.toolName === "apply_patch" && !line.detail && !line.status;
}

function shouldStartDiscordProgressDraftNow(
  line: string | ChannelProgressDraftLine | undefined,
): boolean {
  return typeof line === "object" && line?.kind === "patch" && Boolean(line.detail);
}

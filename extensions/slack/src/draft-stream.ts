import type { MessageMetadata } from "@slack/types";
import type { Block, KnownBlock } from "@slack/web-api";
import { createFinalizableDraftLifecycle } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { resolveDefaultSlackAccountId } from "./accounts.js";
import { deleteSlackMessage, editSlackMessage, editSlackRenderedMessage } from "./actions.js";
import { trackSlackDraftMessage } from "./draft-message-boundaries.js";
import { formatSlackError } from "./errors.js";
import { normalizeSlackOutboundText } from "./format.js";
import { SLACK_TEXT_LIMIT } from "./limits.js";
import type { SlackEventScope } from "./monitor/event-scope.js";
import type { SlackSendIdentity } from "./send.js";
import { sendMessageSlack } from "./send.js";
import { truncateSlackText } from "./truncate.js";

const DEFAULT_THROTTLE_MS = 1000;

type SlackDraftStreamUpdate =
  | string
  | {
      text: string;
      escapeMentions?: true;
      blocks?: (Block | KnownBlock)[];
      allowNewMessage?: boolean;
    };

type SlackVisibleDraftUpdate = {
  text: string;
  blocks?: (Block | KnownBlock)[];
  textIsSlackMrkdwn?: true;
};

type SlackDraftMessage = {
  channelId: string;
  messageId: string;
  detachedByHuman?: boolean;
  retained?: boolean;
  stopTracking?: () => void;
};

export function createSlackDraftStream(params: {
  target: string;
  cfg: OpenClawConfig;
  token: string;
  accountId?: string;
  eventScope?: SlackEventScope;
  identity?: SlackSendIdentity;
  maxChars?: number;
  throttleMs?: number;
  resolveThreadTs?: () => string | undefined;
  replyRootSessionKey?: string;
  metadata?: MessageMetadata;
  warn?: (message: string) => void;
}) {
  const maxChars = Math.min(params.maxChars ?? SLACK_TEXT_LIMIT, SLACK_TEXT_LIMIT);
  const throttleMs = Math.max(250, params.throttleMs ?? DEFAULT_THROTTLE_MS);

  let streamMessage: SlackDraftMessage | undefined;
  let lastSentKey = "";
  let preserveHumanReplies = false;
  const streamState = { stopped: false, final: false };

  const normalizeUpdate = (update: SlackDraftStreamUpdate) =>
    typeof update === "string" ? { text: update } : update;
  const clearMessageId = () => {
    streamMessage = undefined;
    lastSentKey = "";
  };
  const editPreview = (message: SlackDraftMessage, update: SlackVisibleDraftUpdate) =>
    (update.textIsSlackMrkdwn ? editSlackRenderedMessage : editSlackMessage)(
      message.channelId,
      message.messageId,
      update.text,
      {
        cfg: params.cfg,
        token: params.token,
        accountId: params.accountId,
        ...(params.eventScope ? { client: params.eventScope.client } : {}),
        ...(update.blocks ? { blocks: update.blocks } : {}),
        nativeLists: false,
      },
    );

  const resolveVisibleUpdate = (
    update: Exclude<SlackDraftStreamUpdate, string>,
    text: string,
  ): SlackVisibleDraftUpdate => ({
    text: update.escapeMentions
      ? normalizeSlackOutboundText(text, {
          mentions: "escape-controls",
          tableMode: resolveMarkdownTableMode({
            cfg: params.cfg,
            channel: "slack",
            accountId: params.accountId ?? resolveDefaultSlackAccountId(params.cfg),
          }),
        })
      : text,
    ...(update.blocks ? { blocks: update.blocks } : {}),
    ...(update.escapeMentions ? { textIsSlackMrkdwn: true as const } : {}),
  });
  const removeMessage = (message: SlackDraftMessage) =>
    deleteSlackMessage(message.channelId, message.messageId, {
      token: params.token,
      accountId: params.accountId,
      ...(params.eventScope ? { client: params.eventScope.client } : {}),
    });

  const sendOrEditStreamMessage = async (pending: SlackDraftStreamUpdate) => {
    const update = normalizeUpdate(pending);
    const trimmed = update.text.trimEnd();
    if (!trimmed) {
      return;
    }
    if (!streamMessage && update.allowNewMessage === false) {
      return;
    }
    if (trimmed.length > maxChars) {
      streamState.stopped = true;
      params.warn?.(`slack stream preview stopped (text length ${trimmed.length} > ${maxChars})`);
      return;
    }
    const visibleUpdate = resolveVisibleUpdate(update, trimmed);
    const sentKey = JSON.stringify(visibleUpdate);
    if (sentKey === lastSentKey) {
      return;
    }
    lastSentKey = sentKey;
    try {
      if (streamMessage) {
        await editPreview(streamMessage, visibleUpdate);
        return;
      }
      const threadTs = params.resolveThreadTs?.();
      await lifecycle.createMessage(
        async () => {
          const sent = await sendMessageSlack(params.target, visibleUpdate.text, {
            cfg: params.cfg,
            token: params.token,
            accountId: params.accountId,
            threadTs,
            identity: params.identity,
            eventScope: params.eventScope,
            ...(visibleUpdate.textIsSlackMrkdwn ? { textIsSlackMrkdwn: true } : {}),
            nativeLists: false,
            ...(params.metadata ? { metadata: params.metadata } : {}),
            ...(visibleUpdate.blocks ? { blocks: visibleUpdate.blocks } : {}),
          });
          return sent.channelId && sent.messageId
            ? { channelId: sent.channelId, messageId: sent.messageId }
            : undefined;
        },
        (sentMessage) => {
          if (!sentMessage) {
            streamState.stopped = true;
            params.warn?.("slack stream preview stopped (missing identifiers from sendMessage)");
            return false;
          }
          const { channelId, messageId } = sentMessage;
          streamMessage = sentMessage;
          sentMessage.stopTracking = trackSlackDraftMessage({
            accountId: params.accountId,
            teamId: params.eventScope?.teamId,
            channelId,
            threadTs,
            messageTs: messageId,
            onInterveningMessage: () => {
              if (
                streamMessage === sentMessage &&
                (!streamState.stopped || params.replyRootSessionKey)
              ) {
                forceNewMessage("human");
              }
            },
            onThreadReply: () => {
              sentMessage.retained = true;
              return params.replyRootSessionKey;
            },
          }).stop;
          return true;
        },
        { defer: true },
      );
    } catch (err) {
      stopTrackingConversationBoundary();
      streamState.stopped = true;
      params.warn?.(`slack stream preview failed: ${formatSlackError(err)}`);
    }
  };
  const lifecycle = createFinalizableDraftLifecycle<SlackDraftMessage, SlackDraftStreamUpdate>({
    throttleMs,
    coalesceInFlight: true,
    state: streamState,
    sendOrEditStreamMessage,
    emptyValue: "",
    isEmpty: (value) => !normalizeUpdate(value).text.trim(),
    readMessageId: () => streamMessage,
    clearMessageId,
    isValidMessageId: (value): value is SlackDraftMessage =>
      typeof value === "object" && value !== null,
    deleteMessage: async (message) => {
      message.stopTracking?.();
      if (!message.retained && !(preserveHumanReplies && message.detachedByHuman)) {
        await removeMessage(message);
      }
      return true;
    },
    warn: params.warn,
    warnPrefix: "slack stream preview cleanup failed",
  });
  const { loop, update, discardPending, seal } = lifecycle;

  const stopTrackingConversationBoundary = () => {
    if (!params.replyRootSessionKey) {
      streamMessage?.stopTracking?.();
    }
  };

  const dropDetachedMessages = () =>
    lifecycle.cleanupPending(() => {
      preserveHumanReplies = false;
    });

  const stop = async () => {
    await discardPending();
    streamMessage?.stopTracking?.();
  };

  const clear = async (options?: { preserveHumanReplies?: boolean }) => {
    await lifecycle.clearWithStop(async () => {
      await stop();
      preserveHumanReplies = options?.preserveHumanReplies === true;
    });
  };

  const forceNewMessage = (reason: "turn" | "human" = "turn") => {
    stopTrackingConversationBoundary();
    if (streamMessage && (!streamMessage.retained || params.replyRootSessionKey)) {
      streamMessage.detachedByHuman = reason === "human";
      void lifecycle.retire(streamMessage, { defer: true });
    }
    if (reason === "turn") {
      lifecycle.reset("discard", "keep");
    } else {
      streamState.final = false;
      lifecycle.resetMessage("keep");
    }
  };

  const finalizeMessage = async (
    messageId: string,
    editFinal: () => Promise<void>,
  ): Promise<boolean> => {
    const currentMessage = streamMessage;
    if (!currentMessage || currentMessage.messageId !== messageId) {
      return false;
    }
    await editFinal();
    currentMessage.retained = true;
    currentMessage.stopTracking?.();
    return true;
  };

  const retainMessage = (external?: { channelId: string; messageId: string }) => {
    const message: SlackDraftMessage | undefined =
      external ?? (streamState.stopped ? undefined : streamMessage);
    if (!message) {
      return undefined;
    }
    if (!external) {
      lifecycle.resetMessage("keep");
    }
    return {
      edit: async (next: Exclude<SlackDraftStreamUpdate, string>) => {
        const text = truncateSlackText(next.text.trimEnd(), maxChars);
        await editPreview(message, resolveVisibleUpdate(next, text));
      },
      remove: async () => {
        if (message.retained) {
          return false;
        }
        await removeMessage(message);
        return true;
      },
      release: () => message.stopTracking?.(),
    };
  };

  return {
    update,
    retainMessage,
    flush: loop.flush,
    clear,
    discardPending,
    stop,
    seal,
    forceNewMessage,
    dropDetachedMessages,
    finalizeMessage,
    messageId: () => streamMessage?.messageId,
    channelId: () => streamMessage?.channelId,
  };
}

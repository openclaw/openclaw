import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import { readBooleanParam } from "openclaw/plugin-sdk/boolean-param";
import {
  jsonResult,
  readReactionParams,
  readStringArrayParam,
  readStringOrNumberParam,
  readStringParam,
  resolvePollMaxSelections,
  resolveReactionMessageId,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { normalizeOutboundLocation } from "openclaw/plugin-sdk/channel-inbound";
import {
  buildOutboundSessionContext,
  sendDurableMessageBatch,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  normalizeMessagePresentation,
  renderMessagePresentationFallbackText,
} from "openclaw/plugin-sdk/interactive-runtime";
import type { MessagePresentation } from "openclaw/plugin-sdk/interactive-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { isCronRunSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import {
  createTelegramActionGate,
  resolveDefaultTelegramAccountId,
  resolveTelegramPollActionGateState,
} from "./accounts.js";
import { TELEGRAM_MESSAGE_ACTION_MAP } from "./action-names.js";
import {
  normalizeTelegramDeliveryPin,
  readTelegramChatId,
  readTelegramForumTopicIconColor,
  readTelegramMessageEffectId,
  readTelegramPositiveIntegerParam,
  readTelegramReplyToMessageId,
  readTelegramSendMediaUrls,
  readTelegramThreadId,
} from "./action-params.js";
import {
  appendTelegramDroppedControlFallback,
  buildTelegramControlDegradation,
  resolveTelegramButtonsFromParams,
  type TelegramDroppedControl,
} from "./button-types.js";
import type { TelegramDraftPreview } from "./draft-stream-message.js";
import { downloadTelegramHistoryFileAction } from "./history-file-download.js";
import { readTelegramHistoryAction } from "./history-read.js";
import { telegramInboundEventDelivery } from "./inbound-event-delivery.js";
import {
  resolveTelegramInlineButtonsScope,
  resolveTelegramTargetChatType,
} from "./inline-buttons.js";
import { resolveTelegramInteractiveTextFallback } from "./interactive-fallback.js";
import {
  resolveTelegramConversationReadChatId,
  resolveTelegramMessageMutationChatId,
  type TelegramMessageMutationContext,
} from "./message-topic-binding.js";
import { rejectTelegramNativeButtonParams } from "./native-button-params.js";
import { resolveTelegramPollVisibility } from "./poll-visibility.js";
import { renderTelegramAccountProgressDraftPreview } from "./progress-draft-preview.js";
import { resolveTelegramReactionLevel } from "./reaction-level.js";
import { resolveTelegramRichMessages } from "./rich-messages-config.js";
import {
  createForumTopicTelegram,
  deleteMessageTelegram,
  editForumTopicTelegram,
  editMessageReplyMarkupTelegram,
  editMessageTelegram,
  getTelegramAllowedReactions,
  reactMessageTelegram,
  sendPollTelegram,
  sendStickerTelegram,
} from "./send.js";
import { TELEGRAM_SUPPORTED_REACTION_EMOJI_LIST } from "./status-reaction-variants.js";
import { getCacheStats, searchStickers } from "./sticker-cache.js";
import { normalizeTelegramOutboundTarget } from "./targets.js";
import { resolveTelegramToken } from "./token.js";
import { formatTelegramDeliveryTarget } from "./topic-conversation.js";
import { resolveTelegramTopicNameCacheScope, updateTopicName } from "./topic-name-cache.js";

const TELEGRAM_EMOJI_LIST_LIMIT = 100;
const TELEGRAM_REACTION_HINT_LIMIT = 20;
const TELEGRAM_DEFAULT_REACTIONS = TELEGRAM_SUPPORTED_REACTION_EMOJI_LIST.map((emoji) => ({
  type: "emoji" as const,
  emoji,
}));
const TELEGRAM_ACTION_ALIASES = {
  ...TELEGRAM_MESSAGE_ACTION_MAP,
  createForumTopic: "createForumTopic",
  deleteMessage: "deleteMessage",
  downloadFile: "downloadFile",
  editForumTopic: "editForumTopic",
  editMessage: "editMessage",
  searchSticker: "searchSticker",
  sendMessage: "sendMessage",
  sendSticker: "sendSticker",
  stickerCacheStats: "stickerCacheStats",
} as const;

type TelegramActionName = (typeof TELEGRAM_ACTION_ALIASES)[keyof typeof TELEGRAM_ACTION_ALIASES];
type ConversationReadInvocationOrigin = NonNullable<
  ChannelMessageActionContext["conversationReadOrigin"]
>;
function normalizeTelegramActionName(action: string): TelegramActionName {
  const normalized = TELEGRAM_ACTION_ALIASES[action as keyof typeof TELEGRAM_ACTION_ALIASES];
  if (!normalized) {
    throw new Error(`Unsupported Telegram action: ${action}`);
  }
  return normalized;
}

export async function handleTelegramAction(
  params: Record<string, unknown>,
  cfg: OpenClawConfig,
  options?: {
    mediaAccess?: ChannelMessageActionContext["mediaAccess"];
    mediaLocalRoots?: readonly string[];
    mediaReadFile?: (filePath: string) => Promise<Buffer>;
    agentId?: string;
    sessionKey?: string | null;
    senderIsOwner?: boolean;
    inboundEventKind?: string;
    gatewayClientScopes?: readonly string[];
    deliveryRetryOwner?: ChannelMessageActionContext["deliveryRetryOwner"];
    onPlatformSendDispatch?: ChannelMessageActionContext["onPlatformSendDispatch"];
    assertDirectAdapterHandoff?: ChannelMessageActionContext["assertDirectAdapterHandoff"];
    signal?: AbortSignal;
    skipQueue?: boolean;
    conversationReadOrigin?: ConversationReadInvocationOrigin;
    requesterAccountId?: string | null;
    requesterSenderId?: string | null;
    reply?: ChannelMessageActionContext["reply"];
    progressSnapshot?: ChannelMessageActionContext["progressSnapshot"];
    toolContext?: TelegramMessageMutationContext["toolContext"];
  },
): Promise<AgentToolResult<unknown>> {
  rejectTelegramNativeButtonParams(params);
  const action = normalizeTelegramActionName(readStringParam(params, "action", { required: true }));
  const accountId = readStringParam(params, "accountId");
  const isActionEnabled = createTelegramActionGate({
    cfg,
    accountId,
  });
  const apiOptions = {
    cfg,
    accountId,
    gatewayClientScopes: options?.gatewayClientScopes,
    assertPlatformSendAuthorized: options?.assertDirectAdapterHandoff,
  };
  const requireToken = () => {
    const token = resolveTelegramToken(cfg, { accountId }).token;
    if (!token) {
      throw new Error(
        "Telegram bot token missing. Set TELEGRAM_BOT_TOKEN or channels.telegram.botToken.",
      );
    }
    return token;
  };
  const notifyVisibleOutboundSuccess = (to: string, messageThreadId?: number | null) => {
    telegramInboundEventDelivery.notify({
      sessionKey: options?.sessionKey ?? undefined,
      to: formatTelegramDeliveryTarget(to, messageThreadId),
      accountId,
      inboundEventKind: options?.inboundEventKind,
    });
  };
  const droppedControls: TelegramDroppedControl[] = [];
  const resolveButtons = (to: string, presentation?: MessagePresentation) =>
    resolveTelegramButtonsFromParams(params, presentation, {
      allowWebAppButtons: resolveTelegramTargetChatType(to) === "direct",
      supportsDisabled: resolveTelegramRichMessages({ cfg, accountId }),
      onDroppedControl: (control) => droppedControls.push(control),
    });
  const requireInlineButtonsScope = () => {
    const scope = resolveTelegramInlineButtonsScope({ cfg, accountId });
    if (scope === "off") {
      throw new Error(
        'Telegram inline buttons are disabled. Set channels.telegram.capabilities.inlineButtons to "dm", "group", "all", or "allowlist".',
      );
    }
    return scope;
  };

  if (action === "read") {
    return await readTelegramHistoryAction(params, cfg, options);
  }

  if (action === "downloadFile") {
    return await downloadTelegramHistoryFileAction(params, cfg, options);
  }

  if (action === "emoji-list") {
    if (!isActionEnabled("reactions")) {
      throw new Error("Telegram reactions are disabled via actions.reactions.");
    }
    const chatId = resolveTelegramConversationReadChatId({
      chatId:
        readStringOrNumberParam(params, "chatId") ??
        readStringOrNumberParam(params, "channelId") ??
        readStringOrNumberParam(params, "to"),
      cfg,
      accountId,
      context: options,
    });
    const token = requireToken();
    const limit = Math.min(
      readTelegramPositiveIntegerParam(params, "limit") ?? TELEGRAM_EMOJI_LIST_LIMIT,
      TELEGRAM_EMOJI_LIST_LIMIT,
    );
    const allowed = await getTelegramAllowedReactions(chatId, {
      cfg,
      token,
      accountId,
    });
    const reactions = allowed ?? TELEGRAM_DEFAULT_REACTIONS;
    return jsonResult({
      ok: true,
      emojis: reactions
        .slice(0, limit)
        .map((reaction) =>
          reaction.type === "emoji"
            ? { name: reaction.emoji, identifier: reaction.emoji }
            : { identifier: reaction.custom_emoji_id, type: "custom_emoji" },
        ),
      ...(allowed === null ? { note: "All standard Telegram reactions are allowed." } : {}),
    });
  }

  if (action === "react") {
    const rejectReaction = (reason: string, hint: string) =>
      jsonResult({ ok: false, reason, hint });
    const missingMessageId = () =>
      rejectReaction(
        "missing_message_id",
        "Telegram reaction requires a valid messageId (or inbound context fallback). Do not retry.",
      );
    const reactionLevelInfo = resolveTelegramReactionLevel({
      cfg,
      accountId,
    });
    if (!reactionLevelInfo.agentReactionsEnabled) {
      return rejectReaction(
        "disabled",
        `Telegram agent reactions disabled (reactionLevel="${reactionLevelInfo.level}"). Do not retry.`,
      );
    }
    if (!isActionEnabled("reactions")) {
      return rejectReaction(
        "disabled",
        "Telegram reactions are disabled via actions.reactions. Do not retry.",
      );
    }
    const chatId = readTelegramChatId(params);
    let explicitMessageId: number | undefined;
    try {
      explicitMessageId = readTelegramPositiveIntegerParam(params, "messageId");
    } catch {
      return missingMessageId();
    }
    const messageId = explicitMessageId ?? resolveReactionMessageId({ args: params });
    if (typeof messageId !== "number" || !Number.isFinite(messageId) || messageId <= 0) {
      return missingMessageId();
    }
    const { emoji, remove, isEmpty } = readReactionParams(params, {
      removeErrorMessage: "Emoji is required to remove a Telegram reaction.",
    });
    const token = resolveTelegramToken(cfg, { accountId }).token;
    if (!token) {
      return rejectReaction("missing_token", "Telegram bot token missing. Do not retry.");
    }
    let reactionResult: Awaited<ReturnType<typeof reactMessageTelegram>>;
    let authorizedChatId: string | number = chatId ?? "";
    const describeAllowedReactions = async () => {
      const reactions = await getTelegramAllowedReactions(authorizedChatId, {
        cfg,
        token,
        accountId,
      }).catch(() => undefined);
      if (reactions === undefined) {
        return "";
      }
      const allowed = reactions ?? TELEGRAM_DEFAULT_REACTIONS;
      const emojis = allowed
        .filter((reaction) => reaction.type === "emoji")
        .slice(0, TELEGRAM_REACTION_HINT_LIMIT)
        .map((reaction) => reaction.emoji);
      const customIds = allowed
        .filter((reaction) => reaction.type === "custom_emoji")
        .slice(0, TELEGRAM_REACTION_HINT_LIMIT - emojis.length)
        .map((reaction) => reaction.custom_emoji_id);
      const customSample = customIds.length ? `numeric custom IDs ${customIds.join(", ")}` : "";
      const sample = [emojis.join(" "), customSample].filter(Boolean).join("; ");
      return sample ? ` This chat allows: ${sample}.` : "";
    };
    try {
      authorizedChatId = await resolveTelegramMessageMutationChatId({
        chatId: chatId ?? "",
        messageId,
        cfg,
        accountId,
        context: options,
      });
      reactionResult = await reactMessageTelegram(authorizedChatId, messageId, emoji ?? "", {
        ...apiOptions,
        token,
        remove,
      });
    } catch (err) {
      const isInvalid = String(err).includes("REACTION_INVALID");
      return jsonResult({
        ok: false,
        reason: isInvalid ? "REACTION_INVALID" : "error",
        emoji,
        hint: isInvalid
          ? `This reaction is unavailable.${await describeAllowedReactions()}`
          : "Reaction failed. Do not retry.",
      });
    }
    const change = remove || isEmpty ? { removed: true } : { added: emoji };
    if (!reactionResult.ok) {
      const allowedHint = await describeAllowedReactions();
      return jsonResult({
        ok: false,
        warning: `${reactionResult.warning}${allowedHint}`,
        ...change,
      });
    }
    return jsonResult({ ok: true, ...change });
  }

  if (action === "sendMessage") {
    if (!isActionEnabled("sendMessage")) {
      throw new Error("Telegram sendMessage is disabled.");
    }
    const to = normalizeTelegramOutboundTarget(readStringParam(params, "to", { required: true }));
    const mediaUrls = readTelegramSendMediaUrls(params);
    const firstMediaUrl = mediaUrls[0];
    const location = normalizeOutboundLocation(params.location);
    const presentation = normalizeMessagePresentation(params.presentation);
    const buttons = resolveButtons(to, presentation);
    const hasButtons = Array.isArray(buttons) && buttons.length > 0;
    const hasLocation = Boolean(location);
    const interactive = params.interactive;
    const explicitContent =
      readStringParam(params, "content", { allowEmpty: true }) ??
      readStringParam(params, "message", { allowEmpty: true }) ??
      readStringParam(params, "caption", { allowEmpty: true });
    const unsupportedBlocks =
      presentation?.blocks.filter((block) => block.type === "chart" || block.type === "table") ??
      [];
    const presentationText =
      explicitContent == null && presentation
        ? renderMessagePresentationFallbackText({ presentation })
        : explicitContent != null && unsupportedBlocks.length > 0
          ? renderMessagePresentationFallbackText({
              text: explicitContent,
              presentation: { ...presentation, blocks: unsupportedBlocks },
            })
          : undefined;
    const interactiveText =
      explicitContent == null && !presentation
        ? resolveTelegramInteractiveTextFallback({ interactive })
        : undefined;
    const preparedContent =
      (presentationText?.trim() ? presentationText : undefined) ??
      explicitContent ??
      (interactiveText?.trim() ? interactiveText : undefined);
    if (preparedContent == null && !firstMediaUrl && !hasButtons && !hasLocation) {
      throw new Error("content required.");
    }
    const sendContent = preparedContent ?? "";
    const content =
      droppedControls.length > 0 && explicitContent != null
        ? appendTelegramDroppedControlFallback(sendContent, droppedControls)
        : sendContent;
    const droppedControlFallback = appendTelegramDroppedControlFallback("", droppedControls);
    const hasOnlyDroppedControlFallback =
      explicitContent == null &&
      droppedControlFallback.length > 0 &&
      content.trim() === droppedControlFallback.trim();
    const asVideoNote = readBooleanParam(params, "asVideoNote") ?? false;
    if (
      location &&
      ((content.trim() && !hasOnlyDroppedControlFallback) || mediaUrls.length > 0 || asVideoNote)
    ) {
      throw new Error("Telegram location sends cannot be combined with message text or media.");
    }
    if (asVideoNote && mediaUrls.length !== 1) {
      throw new Error("Telegram video notes require exactly one media attachment.");
    }
    if (buttons) {
      const inlineButtonsScope = requireInlineButtonsScope();
      if (inlineButtonsScope === "dm" || inlineButtonsScope === "group") {
        const targetType = resolveTelegramTargetChatType(to);
        if (targetType === "unknown") {
          throw new Error(
            `Telegram inline buttons require a numeric chat id when inlineButtons="${inlineButtonsScope}".`,
          );
        }
        if (inlineButtonsScope === "dm" && targetType !== "direct") {
          throw new Error('Telegram inline buttons are limited to DMs when inlineButtons="dm".');
        }
        if (inlineButtonsScope === "group" && targetType !== "group") {
          throw new Error(
            'Telegram inline buttons are limited to groups when inlineButtons="group".',
          );
        }
      }
    }
    const replyToMessageId = readTelegramReplyToMessageId(params);
    const messageThreadId = readTelegramThreadId(params);
    const quoteText = readStringParam(params, "quoteText", { trim: false });
    const messageEffectId = readTelegramMessageEffectId(params, to);
    requireToken();
    const asVoice = readBooleanParam(params, "asVoice");
    const silent = readBooleanParam(params, "silent");
    const forceDocument =
      readBooleanParam(params, "forceDocument") ?? readBooleanParam(params, "asDocument") ?? false;
    const pin = normalizeTelegramDeliveryPin(params);
    const telegramData =
      buttons || quoteText || messageEffectId
        ? {
            ...(buttons ? { buttons } : {}),
            ...(quoteText ? { quoteText } : {}),
            ...(messageEffectId ? { messageEffectId } : {}),
          }
        : undefined;
    const payload: ReplyPayload = {
      text: content,
      ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
      ...(asVoice === true ? { audioAsVoice: true } : {}),
      // Only marks speech; the text stays out so history and hooks do not save it.
      ...(readStringParam(params, "spokenText") ? { spokenText: "" } : {}),
      ...(asVideoNote ? { videoAsNote: true } : {}),
      ...(location ? { location } : {}),
      ...(pin ? { delivery: { pin } } : {}),
      ...(telegramData ? { channelData: { telegram: telegramData } } : {}),
    };
    const mediaAccess =
      options?.mediaAccess ??
      (options?.mediaLocalRoots || options?.mediaReadFile
        ? {
            ...(options.mediaLocalRoots ? { localRoots: options.mediaLocalRoots } : {}),
            ...(options.mediaReadFile ? { readFile: options.mediaReadFile } : {}),
          }
        : undefined);
    const outboundSession = buildOutboundSessionContext({
      cfg,
      agentId: options?.agentId,
      sessionKey: options?.sessionKey,
      requesterAccountId: accountId,
    });
    const durableResult = await sendDurableMessageBatch({
      cfg,
      channel: "telegram",
      to,
      accountId,
      payloads: [payload],
      ...(options?.reply
        ? { reply: options.reply }
        : { replyToId: replyToMessageId == null ? undefined : String(replyToMessageId) }),
      threadId: messageThreadId,
      forceDocument,
      silent,
      durability: "required",
      gatewayClientScopes: options?.gatewayClientScopes,
      deliveryRetryOwner: options?.deliveryRetryOwner,
      onPlatformSendDispatch: options?.onPlatformSendDispatch,
      assertDirectAdapterHandoff: options?.assertDirectAdapterHandoff,
      signal: options?.signal,
      skipQueue: options?.skipQueue,
      ...(mediaAccess ? { mediaAccess } : {}),
      ...(outboundSession ? { session: outboundSession } : {}),
    });
    if (durableResult.status === "failed" || durableResult.status === "partial_failed") {
      throw durableResult.error;
    }
    if (durableResult.status === "suppressed") {
      const mayHaveReachedRecipient =
        durableResult.reason === "adapter_returned_no_identity" ||
        durableResult.payloadOutcomes?.some((outcome) =>
          outcome.status === "failed"
            ? outcome.sentBeforeError
            : outcome.status === "sent" || outcome.reason === "adapter_returned_no_identity",
        );
      if (mayHaveReachedRecipient) {
        throw new Error("Telegram sendMessage was suppressed before delivery.");
      }
      return jsonResult({ status: "suppressed", reason: durableResult.reason });
    }
    const result = durableResult.results.at(-1);
    const receipt = durableResult.receipt;
    notifyVisibleOutboundSuccess(to, messageThreadId);
    return jsonResult({
      ok: true,
      messageId:
        result?.messageId ?? receipt.primaryPlatformMessageId ?? receipt.platformMessageIds.at(-1),
      chatId: result?.target?.kind === "chat" ? result.target.id : undefined,
      receipt: { threadId: receipt.threadId, replyToId: receipt.replyToId },
      mediaDelivered: receipt.parts.filter(({ kind }) => kind === "media" || kind === "voice")
        .length,
      ...buildTelegramControlDegradation(droppedControls, Boolean(content.trim())),
    });
  }

  if (action === "poll") {
    const pollActionState = resolveTelegramPollActionGateState(isActionEnabled);
    if (!pollActionState.sendMessageEnabled) {
      throw new Error("Telegram sendMessage is disabled.");
    }
    if (!pollActionState.pollEnabled) {
      throw new Error("Telegram polls are disabled.");
    }
    const to = readStringParam(params, "to", { required: true });
    const question =
      readStringParam(params, "question") ??
      readStringParam(params, "pollQuestion", { required: true });
    const answers =
      readStringArrayParam(params, "answers") ??
      readStringArrayParam(params, "pollOption", { required: true });
    const allowMultiselect =
      readBooleanParam(params, "allowMultiselect") ?? readBooleanParam(params, "pollMulti");
    const durationSeconds =
      readTelegramPositiveIntegerParam(params, "durationSeconds") ??
      readTelegramPositiveIntegerParam(params, "pollDurationSeconds");
    const durationHours =
      readTelegramPositiveIntegerParam(params, "durationHours") ??
      readTelegramPositiveIntegerParam(params, "pollDurationHours");
    const replyToMessageId = readTelegramReplyToMessageId(params);
    const messageThreadId = readTelegramThreadId(params);
    const isAnonymous =
      readBooleanParam(params, "isAnonymous") ??
      resolveTelegramPollVisibility({
        pollAnonymous: readBooleanParam(params, "pollAnonymous"),
        pollPublic: readBooleanParam(params, "pollPublic"),
      });
    const silent = readBooleanParam(params, "silent");
    const token = requireToken();
    const result = await sendPollTelegram(
      to,
      {
        question,
        options: answers,
        maxSelections: resolvePollMaxSelections(answers.length, allowMultiselect ?? false),
        durationSeconds,
        durationHours,
      },
      {
        ...apiOptions,
        token,
        replyToMessageId,
        messageThreadId,
        isAnonymous,
        silent,
      },
    );
    notifyVisibleOutboundSuccess(to, messageThreadId);
    return jsonResult({
      ok: true,
      messageId: result.messageId,
      chatId: result.chatId,
      pollId: result.pollId,
      ...(result.pollAnswerRouting ? { pollAnswerRouting: result.pollAnswerRouting } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
    });
  }

  if (action === "deleteMessage" || action === "editMessage") {
    if (!isActionEnabled(action)) {
      throw new Error(`Telegram ${action} is disabled.`);
    }
    const chatId = readTelegramChatId(params);
    const messageId = readTelegramPositiveIntegerParam(params, "messageId");
    if (messageId === undefined) {
      throw new Error("messageId required");
    }
    const authorizedChatId = await resolveTelegramMessageMutationChatId({
      chatId: chatId ?? "",
      messageId,
      cfg,
      accountId,
      context: options,
    });
    if (action === "deleteMessage") {
      const result = await deleteMessageTelegram(authorizedChatId, messageId, {
        ...apiOptions,
      });
      if (!result.ok) {
        return jsonResult({ ok: false, deleted: false, warning: result.warning });
      }
      return jsonResult({ ok: true, deleted: true });
    }
    let content =
      readStringParam(params, "content", { allowEmpty: false }) ??
      readStringParam(params, "message", { allowEmpty: false });
    let caption = readStringParam(params, "caption", { allowEmpty: true });
    let progressPreview: TelegramDraftPreview | undefined;
    if (options?.progressSnapshot) {
      progressPreview = renderTelegramAccountProgressDraftPreview(options.progressSnapshot, {
        cfg,
        accountId,
      });
      content = progressPreview.text;
    }
    const buttons =
      resolveButtons(chatId ?? "") ??
      (droppedControls.length > 0 &&
      droppedControls.every((control) => control.reason === "disabled_unsupported")
        ? []
        : undefined);
    if (droppedControls.length > 0) {
      if (caption != null) {
        caption = appendTelegramDroppedControlFallback(caption, droppedControls);
      } else if (content != null) {
        content = appendTelegramDroppedControlFallback(content, droppedControls);
      }
    }
    if (content == null && caption == null && buttons === undefined) {
      const degradation = buildTelegramControlDegradation(droppedControls, false);
      if (degradation) {
        return jsonResult({ ok: false, ...degradation });
      }
      throw new Error("content required.");
    }
    if (buttons !== undefined) {
      requireInlineButtonsScope();
    }
    const token = requireToken();
    const markupOnly = content == null && caption == null && buttons !== undefined;
    const editOptions = {
      ...apiOptions,
      token,
    };
    const result = markupOnly
      ? await editMessageReplyMarkupTelegram(authorizedChatId, messageId, buttons, editOptions)
      : await editMessageTelegram(
          authorizedChatId,
          messageId,
          progressPreview?.parseMode === "HTML"
            ? progressPreview.text.replaceAll("<br>", "\n")
            : (progressPreview?.text ?? caption ?? content ?? ""),
          {
            ...editOptions,
            buttons,
            editMode: progressPreview ? "text" : caption != null ? "caption" : "auto",
            ...(progressPreview
              ? {
                  textMode: progressPreview.parseMode === "HTML" ? "html" : "markdown",
                  richMessage: progressPreview.richMessage,
                }
              : {}),
          },
        );
    return jsonResult({
      ok: true,
      messageId: result.messageId,
      chatId: result.chatId,
      ...buildTelegramControlDegradation(droppedControls, !markupOnly),
    });
  }

  if (action === "sendSticker" || action === "searchSticker") {
    if (!isActionEnabled("sticker", false)) {
      throw new Error(
        "Telegram sticker actions are disabled. Set channels.telegram.actions.sticker to true.",
      );
    }
  }

  if (action === "sendSticker") {
    const to =
      readStringParam(params, "to") ?? readStringParam(params, "target", { required: true });
    const fileId =
      readStringParam(params, "fileId") ?? readStringArrayParam(params, "stickerId")?.[0];
    if (!fileId) {
      throw new Error("fileId is required.");
    }
    const replyToMessageId = readTelegramReplyToMessageId(params);
    const messageThreadId = readTelegramThreadId(params);
    const token = requireToken();
    const result = await sendStickerTelegram(to, fileId, {
      ...apiOptions,
      token,
      replyToMessageId,
      messageThreadId,
      silent: readBooleanParam(params, "silent"),
    });
    notifyVisibleOutboundSuccess(to, messageThreadId);
    return jsonResult({
      ok: true,
      messageId: result.messageId,
      chatId: result.chatId,
    });
  }

  if (action === "searchSticker") {
    const query = readStringParam(params, "query", { required: true });
    const limit = readTelegramPositiveIntegerParam(params, "limit") ?? 5;
    const results = await searchStickers(query, limit);
    return jsonResult({
      ok: true,
      count: results.length,
      stickers: results.map((s) => ({
        fileId: s.fileId,
        emoji: s.emoji,
        description: s.description,
        setName: s.setName,
      })),
    });
  }

  if (action === "stickerCacheStats") {
    const stats = await getCacheStats();
    return jsonResult({ ok: true, ...stats });
  }

  if (action === "createForumTopic" || action === "editForumTopic") {
    if (!isActionEnabled(action)) {
      throw new Error(`Telegram ${action} is disabled.`);
    }
    const chatId = readTelegramChatId(params);
    if (action === "createForumTopic") {
      const continueSession = readBooleanParam(params, "continueSession") === true;
      const sourceSessionKey = options?.sessionKey?.trim();
      const bindingAccountId = accountId ?? resolveDefaultTelegramAccountId(cfg);
      const bindingService = continueSession ? getSessionBindingService() : undefined;
      if (bindingService) {
        if (options?.senderIsOwner !== true || !sourceSessionKey) {
          throw new Error(
            "Continuing a session in a Telegram topic requires its owner's active conversation.",
          );
        }
        if (isCronRunSessionKey(sourceSessionKey)) {
          throw new Error("An isolated cron run cannot continue as a Telegram conversation.");
        }
        const capabilities = bindingService.getCapabilities({
          channel: "telegram",
          accountId: bindingAccountId,
        });
        if (!capabilities.bindSupported || !capabilities.placements.includes("current")) {
          throw new Error(
            "Telegram session continuation is unavailable; enable thread bindings before creating the topic.",
          );
        }
        options.assertDirectAdapterHandoff?.();
      }
      const name =
        readStringParam(params, "name") ??
        readStringParam(params, "threadName", { required: true, label: "name" });
      const iconColor = readTelegramForumTopicIconColor(params);
      const iconCustomEmojiId = readStringParam(params, "iconCustomEmojiId");
      const token = requireToken();
      const result = await createForumTopicTelegram(chatId ?? "", name, {
        ...apiOptions,
        token,
        iconColor,
        iconCustomEmojiId,
      });
      if (bindingService && sourceSessionKey) {
        try {
          await bindingService.bind({
            targetSessionKey: sourceSessionKey,
            targetKind: "session",
            conversation: {
              channel: "telegram",
              accountId: bindingAccountId,
              conversationId: `${result.chatId}:topic:${result.topicId}`,
              parentConversationId: result.chatId,
            },
            placement: "current",
            assertCurrent: options?.assertDirectAdapterHandoff,
            metadata: {
              agentId: options?.agentId,
              boundBy: options?.requesterSenderId,
              idleTimeoutMs: 0,
              maxAgeMs: 0,
            },
          });
        } catch (error) {
          return jsonResult({
            ok: false,
            topicCreated: true,
            ...result,
            continuation: { status: "failed", error: formatErrorMessage(error) },
            hint: "The topic already exists. Do not retry topic-create.",
          });
        }
      }
      return jsonResult({
        ok: true,
        topicId: result.topicId,
        name: result.name,
        chatId: result.chatId,
        ...(bindingService
          ? { continuation: { status: "bound", sessionKey: sourceSessionKey } }
          : {}),
      });
    }
    const messageThreadId = readTelegramThreadId(params);
    if (typeof messageThreadId !== "number") {
      throw new Error("messageThreadId or threadId is required.");
    }
    const name = readStringParam(params, "name") ?? readStringParam(params, "threadName");
    const iconCustomEmojiId = readStringParam(params, "iconCustomEmojiId");
    const token = requireToken();
    const result = await editForumTopicTelegram(chatId ?? "", messageThreadId, {
      ...apiOptions,
      token,
      name,
      iconCustomEmojiId,
    });
    if (result.chatId) {
      const patch = {
        ...(name ? { name } : {}),
        ...(iconCustomEmojiId ? { iconCustomEmojiId } : {}),
      };
      if (Object.keys(patch).length > 0) {
        await updateTopicName(
          result.chatId,
          result.messageThreadId,
          patch,
          resolveTelegramTopicNameCacheScope({
            cfg,
            accountId,
            direct: resolveTelegramTargetChatType(result.chatId) === "direct",
          }),
        ).catch(() => {});
      }
    }
    return jsonResult(result);
  }

  throw new Error(`Unsupported Telegram action: ${String(action)}`);
}

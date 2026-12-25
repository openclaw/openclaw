import { randomUUID } from "node:crypto";
import { HTTPFetchError, messagingApi } from "@line/bot-sdk";
import lineBotSdkPackage from "@line/bot-sdk/package.json" with { type: "json" };
import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { createStaleWhileRevalidateCache } from "openclaw/plugin-sdk/collection-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import {
  readProviderJsonResponse,
  readResponseTextLimited,
} from "openclaw/plugin-sdk/provider-http";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithRuntimeDispatcherOrMockedGlobal } from "openclaw/plugin-sdk/runtime-fetch";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveLineAccount } from "./accounts.js";
import { normalizeLineMessage } from "./actions.js";
import { resolveLineChannelAccessToken } from "./channel-access-token.js";
import { normalizeLineMessagingTarget } from "./messaging-target.js";
import { buildLineMediaMessage } from "./outbound-media.js";
import { recordLineSentMessages } from "./outbound-message-log.js";
import { applyLineQuoteToken, withoutLineQuoteTokens } from "./quote-tokens.js";
import { isDefinitiveLineBadRequest, runLinePushWithRetries } from "./send-retry.js";
import {
  createFlexMessage,
  createLocationMessage,
  createQuickReplyItems,
} from "./template-messages.js";
import type { LineOutboundMediaKind, LineSendResult } from "./types.js";

type Message = messagingApi.Message;
type FlexContainer = messagingApi.FlexContainer;
type TemplateMessage = messagingApi.TemplateMessage;
type LineLocation = Parameters<typeof createLocationMessage>[0];

type LineUserProfile = { displayName: string; pictureUrl?: string };
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;
const PROFILE_CACHE_MAX_ENTRIES = 1000;
const profileCache = createStaleWhileRevalidateCache<LineUserProfile | null>({
  maxEntries: PROFILE_CACHE_MAX_ENTRIES,
  ttlMs: PROFILE_CACHE_TTL_MS,
});
const groupNameCache = createStaleWhileRevalidateCache<string | undefined>({
  maxEntries: PROFILE_CACHE_MAX_ENTRIES,
  ttlMs: PROFILE_CACHE_TTL_MS,
});
const LINE_PROVIDER_RESPONSE_MAX_BYTES = 16 * 1024;

interface LineSendOpts {
  cfg: OpenClawConfig;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
  channelAccessToken?: string;
  accountId?: string;
  mediaUrl?: string;
  mediaKind?: LineOutboundMediaKind;
  previewImageUrl?: string;
  durationMs?: number;
  trackingId?: string;
  quoteToken?: string;
  authorize?: () => boolean | Promise<boolean>;
  assertDirectAdapterHandoff?: () => void;
}

type LineClientOpts = Pick<LineSendOpts, "cfg" | "channelAccessToken" | "accountId">;
type LinePushOpts = Pick<
  LineSendOpts,
  | "cfg"
  | "channelAccessToken"
  | "accountId"
  | "quoteToken"
  | "authorize"
  | "assertDirectAdapterHandoff"
>;

function resolveLineProviderMessageIds(
  response: messagingApi.PushMessageResponse | messagingApi.ReplyMessageResponse,
  operation: "push" | "reply",
): { messageId: string; messageIds: string[] } {
  const sentMessages = Array.isArray(response?.sentMessages) ? response.sentMessages : [];
  const messageIds = sentMessages.flatMap((entry) => {
    const id = entry && typeof entry === "object" ? entry.id : undefined;
    const messageId = typeof id === "string" ? id.trim() : "";
    return messageId ? [messageId] : [];
  });
  const messageId = messageIds[0];
  if (!messageId || messageIds.length !== sentMessages.length) {
    throw createChannelPartialDeliveryError(
      new Error(`LINE ${operation} response did not include a sent message id`),
      { messageIds, visibleReplySent: true },
    );
  }
  return { messageId, messageIds };
}

function normalizeTarget(to: string): string {
  const normalized = normalizeLineMessagingTarget(to);
  if (!normalized) {
    throw new Error("Recipient is required for LINE sends");
  }

  if (normalized.length >= 33 && !/^[CUR]/.test(normalized)) {
    throw new Error(
      `Recipient is not a valid LINE id (case-sensitive; expected leading capital C/U/R): ${truncateUtf16Safe(normalized, 4)}…`,
    );
  }

  return normalized;
}

function resolveLineMessagingAccount(opts: LineClientOpts) {
  const cfg = requireRuntimeConfig(opts.cfg, "LINE send");
  const account = resolveLineAccount({
    cfg,
    accountId: opts.accountId,
  });
  const token = resolveLineChannelAccessToken(opts.channelAccessToken, account);
  return { account, token };
}

type LineProviderRequest = messagingApi.PushMessageRequest | messagingApi.ReplyMessageRequest;
type LineProviderResponse = messagingApi.PushMessageResponse | messagingApi.ReplyMessageResponse;

async function sendLineProviderMessages(
  operation: "push" | "reply",
  token: string,
  request: LineProviderRequest,
  {
    authorize,
    assertDirectAdapterHandoff,
  }: Pick<LinePushOpts, "authorize" | "assertDirectAdapterHandoff">,
  retryKey?: string,
  retryWithoutQuote = true,
): Promise<LineProviderResponse> {
  const send = (body: LineProviderRequest) => {
    const post = () =>
      postLineProviderMessages(
        operation,
        token,
        body,
        retryKey,
        authorize,
        assertDirectAdapterHandoff,
      );
    return retryKey ? runLinePushWithRetries(post, "line:push") : post();
  };
  try {
    return await send(request);
  } catch (error) {
    const unquoted =
      retryWithoutQuote && isDefinitiveLineBadRequest(error)
        ? withoutLineQuoteTokens(request.messages)
        : undefined;
    if (!unquoted) {
      throw error;
    }
    return await send({ ...request, messages: unquoted });
  }
}

async function postLineProviderMessages(
  operation: "push" | "reply",
  token: string,
  request: LineProviderRequest,
  retryKey?: string,
  authorize?: LineSendOpts["authorize"],
  assertDirectAdapterHandoff?: () => void,
): Promise<LineProviderResponse> {
  const effect = captureEffectAuthority();
  const requestBody = JSON.stringify(request);
  if (authorize) {
    const authorized = authorize();
    if (!(typeof authorized === "boolean" ? authorized : await authorized)) {
      throw new Error("LINE send authorization denied");
    }
  }
  const response = await effect.initiate(() => {
    assertDirectAdapterHandoff?.();
    return fetchWithRuntimeDispatcherOrMockedGlobal(
      `https://api.line.me/v2/bot/message/${operation}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "User-Agent": `@line/bot-sdk/${lineBotSdkPackage.version}`,
          ...(retryKey ? { "X-Line-Retry-Key": retryKey } : {}),
        },
        body: requestBody,
      },
    );
  });

  const acceptedRetryConflict = retryKey !== undefined && response.status === 409;

  if (!response.ok && !acceptedRetryConflict) {
    const body = await readResponseTextLimited(response, LINE_PROVIDER_RESPONSE_MAX_BYTES).catch(
      () => "",
    );
    const redactedBody = redactToolPayloadText(body);
    throw new HTTPFetchError(`${response.status} - ${response.statusText}`, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: redactedBody,
    });
  }

  try {
    return await readProviderJsonResponse<LineProviderResponse>(
      response,
      `LINE ${operation} response`,
      { maxBytes: LINE_PROVIDER_RESPONSE_MAX_BYTES },
    );
  } catch (error) {
    throw createChannelPartialDeliveryError(error, { messageIds: [], visibleReplySent: true });
  }
}

function recordLineOutboundActivity(
  accountId: string,
  delivery: { messageIds: string[]; receipt?: LineSendResult["receipt"] },
): void {
  try {
    recordLineSentMessages(accountId, delivery.messageIds);
    recordChannelActivity({
      channel: "line",
      accountId,
      direction: "outbound",
    });
  } catch (error) {
    throw createChannelPartialDeliveryError(error, {
      messageIds: delivery.messageIds,
      ...(delivery.receipt ? { receipt: delivery.receipt } : {}),
      visibleReplySent: true,
    });
  }
}

function resolveLineReceiptKind(messages: readonly Message[]) {
  const types = new Set(messages.map((message) => message.type));
  if (types.has("audio")) {
    return "voice";
  }
  if (types.has("image") || types.has("video")) {
    return "media";
  }
  if (types.has("flex") || types.has("template") || types.has("location")) {
    return "card";
  }
  if (types.has("text")) {
    return "text";
  }
  return "unknown";
}

async function pushLineMessages(
  to: string,
  messages: Message[],
  opts: LinePushOpts,
  retryWithoutQuote = true,
): Promise<LineSendResult> {
  if (messages.length === 0) {
    throw new Error("Message must be non-empty for LINE sends");
  }

  const { account, token } = resolveLineMessagingAccount(opts);
  const chatId = normalizeTarget(to);
  const normalizedMessages = applyLineQuoteToken(messages, opts.quoteToken).map(
    normalizeLineMessage,
  );
  const retryKey = randomUUID();

  const response = await sendLineProviderMessages(
    "push",
    token,
    { to: chatId, messages: normalizedMessages },
    opts,
    retryKey,
    retryWithoutQuote,
  );
  const { messageId, messageIds } = resolveLineProviderMessageIds(response, "push");
  const result: LineSendResult = {
    messageId,
    chatId,
    receipt: createMessageReceiptFromOutboundResults({
      results: messageIds.map((providerMessageId) => ({
        channel: "line",
        messageId: providerMessageId,
        chatId,
        conversationId: chatId,
        meta: { messageCount: messages.length },
      })),
      kind: resolveLineReceiptKind(messages),
    }),
  };

  recordLineOutboundActivity(account.accountId, { messageIds, receipt: result.receipt });

  return result;
}

export async function pushMessageLine(
  to: string,
  text: string,
  opts: LineSendOpts,
): Promise<LineSendResult> {
  const chatId = normalizeTarget(to);
  const messages: Message[] = [];

  const mediaUrl = opts.mediaUrl?.trim();
  if (mediaUrl) {
    messages.push(await buildLineMediaMessage(mediaUrl, opts, chatId));
  }

  if (text?.trim()) {
    messages.push({ type: "text", text: text.trim() });
  }

  return pushLineMessages(chatId, messages, opts);
}

export async function replyMessageLine(
  replyToken: string,
  messages: Message[],
  opts: LinePushOpts,
): Promise<void> {
  const { account, token } = resolveLineMessagingAccount(opts);
  const normalizedMessages = applyLineQuoteToken(messages, opts.quoteToken).map(
    normalizeLineMessage,
  );
  const response = await sendLineProviderMessages(
    "reply",
    token,
    { replyToken, messages: normalizedMessages },
    opts,
  );
  const { messageIds } = resolveLineProviderMessageIds(response, "reply");
  recordLineOutboundActivity(account.accountId, { messageIds });
}

export async function pushMessagesLine(
  to: string,
  messages: Message[],
  opts: LinePushOpts,
): Promise<LineSendResult> {
  const retryWithoutQuote =
    messages.length === 1 || messages.every((message) => message.type === "text");
  return pushLineMessages(to, messages, opts, retryWithoutQuote);
}

export async function pushLocationMessage(
  to: string,
  location: LineLocation,
  opts: LinePushOpts,
): Promise<LineSendResult> {
  return pushLineMessages(to, [createLocationMessage(location)], opts);
}

export async function pushFlexMessage(
  to: string,
  altText: string,
  contents: FlexContainer,
  opts: LinePushOpts,
): Promise<LineSendResult> {
  return pushLineMessages(to, [createFlexMessage(altText, contents)], opts);
}

export async function pushTemplateMessage(
  to: string,
  template: TemplateMessage,
  opts: LinePushOpts,
): Promise<LineSendResult> {
  return pushLineMessages(to, [template], opts);
}

export async function pushTextMessageWithQuickReplies(
  to: string,
  text: string,
  quickReplyLabels: string[],
  opts: LinePushOpts,
): Promise<LineSendResult> {
  return pushLineMessages(
    to,
    [{ type: "text", text, quickReply: createQuickReplyItems(quickReplyLabels) }],
    opts,
  );
}

export async function showLoadingAnimation(chatId: string, opts: LineClientOpts): Promise<void> {
  const { token } = resolveLineMessagingAccount(opts);
  const client = new messagingApi.MessagingApiClient({ channelAccessToken: token });

  try {
    await client.showLoadingAnimation({
      chatId: normalizeTarget(chatId),
      loadingSeconds: 20,
    });
  } catch (err) {
    logVerbose(`line: loading animation failed (non-fatal): ${String(err)}`);
  }
}

export type LineConversationScope = { groupId?: string; roomId?: string };

function lineProfileCacheKey(
  accountId: string,
  userId: string,
  scope: LineConversationScope,
): string {
  const conversation = scope.groupId
    ? ["group", scope.groupId]
    : scope.roomId
      ? ["room", scope.roomId]
      : ["direct"];
  return JSON.stringify([accountId, "profile", ...conversation, userId]);
}

function fetchLineMemberProfile(
  client: messagingApi.MessagingApiClient,
  userId: string,
  scope: LineConversationScope,
): Promise<{ displayName: string; pictureUrl?: string }> {
  if (scope.groupId) {
    return client.getGroupMemberProfile(scope.groupId, userId);
  }
  if (scope.roomId) {
    return client.getRoomMemberProfile(scope.roomId, userId);
  }
  return client.getProfile(userId);
}

export async function getUserProfile(
  userId: string,
  opts: LineClientOpts & LineConversationScope,
): Promise<LineUserProfile | null> {
  try {
    const { account, token } = resolveLineMessagingAccount(opts);
    const cacheKey = lineProfileCacheKey(account.accountId, userId, opts);
    const load = async () => {
      try {
        const client = new messagingApi.MessagingApiClient({ channelAccessToken: token });
        const profile = await fetchLineMemberProfile(client, userId, opts);
        return { displayName: profile.displayName, pictureUrl: profile.pictureUrl };
      } catch (err) {
        logVerbose(`line: failed to fetch profile for ${userId}: ${String(err)}`);
        return null;
      }
    };
    return (await profileCache.read(cacheKey, load, { allowStale: false })).value;
  } catch (err) {
    logVerbose(`line: failed to fetch profile for ${userId}: ${String(err)}`);
    return null;
  }
}

export async function getUserDisplayName(
  userId: string,
  opts: LineClientOpts & LineConversationScope,
): Promise<string> {
  const profile = await getUserProfile(userId, opts);
  return profile?.displayName ?? userId;
}

export async function getLineGroupName(
  groupId: string,
  opts: LineClientOpts,
): Promise<string | undefined> {
  try {
    const { account, token } = resolveLineMessagingAccount(opts);
    const cacheKey = JSON.stringify([account.accountId, "group", groupId]);
    return (
      await groupNameCache.read(
        cacheKey,
        async () => {
          try {
            const client = new messagingApi.MessagingApiClient({ channelAccessToken: token });
            const summary = await client.getGroupSummary(groupId);
            return summary.groupName.trim() || undefined;
          } catch (err) {
            logVerbose(`line: failed to fetch group summary for ${groupId}: ${String(err)}`);
            return undefined;
          }
        },
        { allowStale: false },
      )
    ).value;
  } catch (err) {
    logVerbose(`line: failed to fetch group summary for ${groupId}: ${String(err)}`);
    return undefined;
  }
}

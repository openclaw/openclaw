import type { messagingApi, webhook } from "@line/bot-sdk";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveDefaultLineAccountId } from "./accounts.js";
import { normalizeLineMessagingTarget } from "./messaging-target.js";

type Message = messagingApi.Message;
type MessageContent = webhook.MessageEvent["message"];

const QUOTE_TOKEN_LIMIT = 500;

const quoteTokensByAccount = new Map<string, Map<string, string>>();

function quoteTokenKey(chatId: string, messageId: string): string | undefined {
  const chat = normalizeLineMessagingTarget(chatId);
  const message = messageId.trim();
  return chat && message ? `${chat}|${message}` : undefined;
}

export function readLineQuoteToken(message: MessageContent): string | undefined {
  return message.type === "text" ||
    message.type === "image" ||
    message.type === "video" ||
    message.type === "sticker"
    ? message.quoteToken
    : undefined;
}

export function recordLineQuoteToken(params: {
  accountId: string;
  chatId: string;
  messageId: string;
  quoteToken: string | undefined;
}): void {
  const quoteToken = params.quoteToken;
  if (!quoteToken) {
    return;
  }
  const key = quoteTokenKey(params.chatId, params.messageId);
  if (!key) {
    return;
  }
  const tokens = quoteTokensByAccount.get(params.accountId) ?? new Map<string, string>();
  quoteTokensByAccount.set(params.accountId, tokens);
  tokens.delete(key);
  tokens.set(key, quoteToken);
  pruneMapToMaxSize(tokens, QUOTE_TOKEN_LIMIT);
}

export function resolveLineQuoteToken(params: {
  cfg: OpenClawConfig;
  accountId: string | null | undefined;
  chatId: string;
  messageId: string | null | undefined;
}): string | undefined {
  const key = params.messageId ? quoteTokenKey(params.chatId, params.messageId) : undefined;
  if (!key) {
    return undefined;
  }
  const accountId = normalizeAccountId(params.accountId ?? resolveDefaultLineAccountId(params.cfg));
  const quoteToken = quoteTokensByAccount.get(accountId)?.get(key);
  if (!quoteToken) {
    logVerbose(
      `line: account ${accountId} remembers no quote token for ${key}; sending the reply unquoted`,
    );
  }
  return quoteToken;
}

const QUOTABLE_OUTBOUND_TYPES: ReadonlySet<Message["type"]> = new Set([
  "text",
  "textV2",
  "sticker",
]);

export function applyLineQuoteToken(
  messages: readonly Message[],
  quoteToken: string | undefined,
  context?: { chatId: string; media: readonly Message[]; location: Message | undefined },
): readonly Message[] {
  if (!quoteToken) {
    return messages;
  }
  const target = messages.findIndex(
    (message) =>
      QUOTABLE_OUTBOUND_TYPES.has(message.type) &&
      message !== context?.location &&
      !context?.media.includes(message),
  );
  if (target < 0) {
    if (context && messages.length) {
      logVerbose(
        `line: nothing in this reply to ${context.chatId} can carry a quote; sending it unquoted`,
      );
    }
    return messages;
  }
  return messages.map((message, index) =>
    index === target ? { ...message, quoteToken } : message,
  );
}

export function withoutLineQuoteTokens(messages: readonly Message[]): Message[] | undefined {
  if (!messages.some((message) => "quoteToken" in message && message.quoteToken)) {
    return undefined;
  }
  return messages.map((message) =>
    "quoteToken" in message ? { ...message, quoteToken: undefined } : message,
  );
}

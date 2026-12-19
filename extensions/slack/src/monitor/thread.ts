import {
  WebAPIPlatformError,
  type ConversationsRepliesResponse,
  type WebClient as SlackWebClient,
} from "@slack/web-api";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import { createStaleWhileRevalidateCache } from "openclaw/plugin-sdk/collection-runtime";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { formatSlackFileReferenceList } from "../file-reference.js";
import type { SlackAttachment, SlackFile } from "../types.js";
import {
  formatSlackForwardedMessage,
  hasSlackTableBlock,
  isSlackUnfurlAttachment,
  resolveSlackBlocksText,
  resolveSlackMessageText as resolveSharedSlackMessageText,
} from "./block-text.js";
import { inferSlackChannelType } from "./channel-type.js";
import { resolveSlackTimestampMs } from "./message-handler/timestamp.js";
import { isTransientSlackApiError } from "./transient-api-error.js";

export type SlackThreadStarter = {
  text: string;
  editedTs?: string;
  userId?: string;
  botId?: string;
  ts?: string;
  files?: SlackFile[];
  attachments?: SlackAttachment[];
};

const threadStarterCache = createStaleWhileRevalidateCache<SlackThreadStarter | null>({
  maxEntries: 2000,
  maxPending: Number.POSITIVE_INFINITY,
  ttlMs: 6 * 60 * 60_000,
  cacheable: (starter) => starter !== null,
});

function formatSlackFilePlaceholder(
  files: Parameters<typeof formatSlackFileReferenceList>[0],
): string {
  return `[attached: ${formatSlackFileReferenceList(files)}]`;
}

function pushUniqueText(
  parts: string[],
  value: string | undefined,
  options: { preserveWhitespace?: boolean } = {},
): void {
  const text = options.preserveWhitespace
    ? readNonBlankString(value)
    : normalizeOptionalString(value);
  if (text && !parts.includes(text)) {
    parts.push(text);
  }
}

function resolveSlackAttachmentFallbackText(
  attachments: SlackAttachment[] | undefined,
): string | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return undefined;
  }

  const result: string[] = [];
  for (const attachment of attachments) {
    const forwarded = attachment.is_share === true;
    const parts: string[] = forwarded ? [] : result;
    const excludeTableBlocks = isSlackUnfurlAttachment(attachment);
    const fallbackBlocks = (blocks: unknown[] | undefined) =>
      excludeTableBlocks ? blocks?.filter((block) => !hasSlackTableBlock([block])) : blocks;
    pushUniqueText(parts, attachment.pretext);
    pushUniqueText(parts, attachment.title);
    pushUniqueText(parts, attachment.text);
    const isTablePlaceholder =
      hasSlackTableBlock(attachment.blocks) &&
      normalizeOptionalString(attachment.fallback) === "[no preview available]";
    if (!isTablePlaceholder) {
      pushUniqueText(parts, attachment.fallback);
    }
    for (const field of attachment.fields ?? []) {
      pushUniqueText(parts, field.title);
      pushUniqueText(parts, field.value);
    }
    pushUniqueText(parts, resolveSlackBlocksText(fallbackBlocks(attachment.blocks))?.text, {
      preserveWhitespace: true,
    });
    pushUniqueText(parts, resolveSlackBlocksText(fallbackBlocks(attachment.message_blocks))?.text, {
      preserveWhitespace: true,
    });
    if (forwarded && parts.length > 0) {
      result.push(formatSlackForwardedMessage(parts.join("\n"), attachment.author_name));
    }
  }
  return result.length > 0 ? result.join("\n") : undefined;
}

export function resolveSlackHistoryMessageText(
  message: {
    text?: string;
    blocks?: unknown[];
    attachments?: SlackAttachment[];
    files?: Parameters<typeof formatSlackFileReferenceList>[0];
  },
  readText = normalizeOptionalString,
): string | undefined {
  const primaryText = readText(message.text);
  const messageText =
    primaryText ??
    resolveSlackAttachmentFallbackText(message.attachments) ??
    (message.attachments?.some(
      (attachment) =>
        attachment.is_share === true &&
        (normalizeOptionalString(attachment.image_url) || attachment.files?.length),
    )
      ? "[Slack media attachment]"
      : undefined);
  const renderedText = resolveSharedSlackMessageText(
    { text: messageText, blocks: message.blocks },
    { preserveMessageTextWhitespace: true },
  );
  const forwardedText = primaryText
    ? resolveSlackAttachmentFallbackText(
        message.attachments?.filter((attachment) => attachment.is_share === true),
      )
    : undefined;
  return (
    resolveSharedSlackMessageText(
      {
        text: [renderedText, forwardedText].filter(Boolean).join("\n"),
        attachments: message.attachments,
      },
      { preserveMessageTextWhitespace: true },
    ) ?? (message.files?.length ? formatSlackFilePlaceholder(message.files) : undefined)
  );
}

type SlackThreadStarterKey = {
  channelId: string;
  threadTs: string;
  workspaceScope: { accountId: string; teamId: string };
};

function threadStarterKey(params: SlackThreadStarterKey): string {
  return JSON.stringify([
    params.workspaceScope.accountId,
    params.workspaceScope.teamId,
    params.channelId,
    params.threadTs,
  ]);
}

export function invalidateSlackThreadStarter(params: SlackThreadStarterKey): void {
  threadStarterCache.delete(threadStarterKey(params));
}

export async function resolveSlackThreadStarter(
  params: SlackThreadStarterKey & {
    client: SlackWebClient;
    refresh?: boolean;
    required?: boolean;
    signal?: AbortSignal;
  },
): Promise<SlackThreadStarter | null> {
  try {
    const { value } = await threadStarterCache.read(
      threadStarterKey(params),
      async () => {
        const response = await params.client.conversations.replies({
          channel: params.channelId,
          ts: params.threadTs,
          limit: 1,
          inclusive: true,
        });
        const message = response?.messages?.[0];
        const text = message ? resolveSlackHistoryMessageText(message) : undefined;
        const files = message?.files?.length ? message.files : undefined;
        if (!message || !text) {
          return null;
        }
        return {
          text,
          userId: message.user,
          botId: message.bot_id,
          ts: message.ts,
          files,
          attachments: message.attachments,
        };
      },
      { allowStale: false, refresh: params.refresh, signal: params.signal },
    );
    return value;
  } catch (err) {
    params.signal?.throwIfAborted();
    logVerbose(
      `slack thread starter fetch failed channel=${params.channelId} ts=${params.threadTs}: ${formatErrorMessage(err)}`,
    );
    if (params.refresh || params.required) {
      if (
        readErrorName(err) === "AbortError" ||
        err instanceof PlatformMessageNotDispatchedError ||
        err instanceof AgentHarnessPreflightError
      ) {
        throw err;
      }
      if (!params.required) {
        return null;
      }
      if (
        err instanceof WebAPIPlatformError &&
        [
          "thread_not_found",
          "channel_not_found",
          "not_found",
          "missing_scope",
          "not_in_channel",
        ].includes(err.data.error ?? "")
      ) {
        return null;
      }
      const message = isTransientSlackApiError(err)
        ? "Slack couldn't refresh this thread's opening message. Please try again."
        : "Slack couldn't refresh this thread's opening message. The reply could not be prepared.";
      throw new AgentHarnessPreflightError(message, { cause: err, userMessage: message });
    }
    return null;
  }
}

type SlackRepliesPageMessage = NonNullable<ConversationsRepliesResponse["messages"]>[number];

const SLACK_THREAD_HISTORY_MAX_PAGES = 3;

function toSlackHistoryMessage(message: SlackRepliesPageMessage, text: string) {
  return {
    text,
    editedTs: message.edited?.ts,
    userId: message.user,
    botId: message.bot_id,
    ts: message.ts,
    files: message.files,
    attachments: message.attachments,
  };
}

export async function resolveSlackThreadHistory(params: {
  channelId: string;
  threadTs: string;
  client: SlackWebClient;
  currentMessageTs?: string;
  limit?: number;
  oldest?: string;
  excludedMessageIds?: ReadonlySet<string>;
  onRetained?: (messages: readonly SlackThreadStarter[]) => void;
  onOmission?: (reason: string, recoverable: boolean) => void;
  assertCurrent?: () => void;
}): Promise<SlackThreadStarter[]> {
  const maxMessages = params.limit ?? 20;
  if (!Number.isFinite(maxMessages) || maxMessages <= 0) {
    return [];
  }

  const fetchLimit = 200;
  const readText =
    inferSlackChannelType(params.channelId) === "im" ? readNonBlankString : normalizeOptionalString;
  const retained: SlackThreadStarter[] = [];
  let cursor: string | undefined;
  let pagesFetched = 0;

  try {
    do {
      pagesFetched += 1;
      params.assertCurrent?.();
      const response = await params.client.conversations.replies({
        channel: params.channelId,
        ts: params.threadTs,
        limit: fetchLimit,
        inclusive: false,
        ...(params.currentMessageTs ? { latest: params.currentMessageTs } : {}),
        ...(params.oldest ? { oldest: params.oldest } : {}),
        ...(cursor ? { cursor } : {}),
      });
      params.assertCurrent?.();

      for (const msg of response.messages ?? []) {
        const timestamp = resolveSlackTimestampMs(msg.ts);
        const text = resolveSlackHistoryMessageText(msg, readText);
        if (!text) {
          continue;
        }
        if (
          !msg.ts ||
          msg.ts === params.currentMessageTs ||
          (params.currentMessageTs &&
            timestamp !== undefined &&
            Number(msg.ts) >= Number(params.currentMessageTs)) ||
          (params.oldest && (timestamp === undefined || Number(msg.ts) <= Number(params.oldest))) ||
          params.excludedMessageIds?.has(msg.ts)
        ) {
          continue;
        }
        if (retained.some((entry) => entry.ts === msg.ts)) {
          continue;
        }
        retained.push(toSlackHistoryMessage(msg, text));
      }
      if (retained.length > maxMessages) {
        retained.splice(0, retained.length - maxMessages);
      }

      cursor = normalizeOptionalString(response.response_metadata?.next_cursor);
      if (response.has_more && !cursor) {
        params.onOmission?.("Slack returned an incomplete thread page without a cursor", true);
        return [];
      }
      if (!cursor || pagesFetched < SLACK_THREAD_HISTORY_MAX_PAGES) {
        params.onRetained?.(retained);
      }
    } while (cursor && pagesFetched < SLACK_THREAD_HISTORY_MAX_PAGES);

    if (cursor) {
      logVerbose(
        `slack thread history capped channel=${params.channelId} ts=${params.threadTs} pages=${SLACK_THREAD_HISTORY_MAX_PAGES}`,
      );
      params.onOmission?.("Slack thread exceeds the three-page automatic history budget", true);
      return [];
    }

    return retained;
  } catch (err) {
    params.assertCurrent?.();
    params.onOmission?.(formatErrorMessage(err), isTransientSlackApiError(err));
    logVerbose(
      `slack thread history fetch failed channel=${params.channelId} ts=${params.threadTs}: ${formatErrorMessage(err)}`,
    );
    return [];
  }
}

export async function resolveSlackChannelHistory(params: {
  channelId: string;
  client: SlackWebClient;
  currentMessageTs: string;
  oldest?: string;
  excludedMessageIds: ReadonlySet<string>;
  limit: number;
  assertCurrent?: () => void;
}): Promise<SlackThreadStarter[]> {
  if (!Number.isFinite(params.limit) || params.limit <= 0) {
    return [];
  }
  const messages: SlackThreadStarter[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let scanned = 0;
  const maxPages = Math.ceil(params.limit / 200);
  for (let page = 0; page < maxPages; page += 1) {
    params.assertCurrent?.();
    const response = await params.client.conversations.history({
      channel: params.channelId,
      latest: params.currentMessageTs,
      ...(params.oldest ? { oldest: params.oldest } : {}),
      inclusive: false,
      limit: Math.min(200, params.limit - scanned),
      ...(cursor ? { cursor } : {}),
    });
    params.assertCurrent?.();
    for (const message of response.messages ?? []) {
      scanned += 1;
      if (
        !message.ts ||
        Number(message.ts) >= Number(params.currentMessageTs) ||
        (params.oldest && Number(message.ts) <= Number(params.oldest)) ||
        params.excludedMessageIds.has(message.ts) ||
        seen.has(message.ts)
      ) {
        continue;
      }
      seen.add(message.ts);
      const text = resolveSlackHistoryMessageText(message);
      if (!text) {
        continue;
      }
      messages.push(toSlackHistoryMessage(message, text));
    }
    cursor = response.response_metadata?.next_cursor?.trim() || undefined;
    if (!cursor || scanned >= params.limit) {
      break;
    }
  }
  // oxlint-disable-next-line unicorn/no-array-reverse -- slice creates a private array.
  return messages.slice(0, params.limit).reverse();
}

import { toInboundMediaFactsWithMetadata } from "openclaw/plugin-sdk/channel-inbound";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ContextVisibilityMode } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { mimeTypeFromFilePath, normalizeMimeType } from "openclaw/plugin-sdk/media-mime";
import { DEFAULT_GROUP_HISTORY_LIMIT, type HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { shouldIncludeSupplementalContext } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { SlackAttachment, SlackFile, SlackMessageEvent } from "../../types.js";
import { resolveSlackUserAllowed } from "../allow-list.js";
import type { SlackMonitorContext } from "../context.js";
import type { SlackEventScope } from "../event-scope.js";
import {
  resolveSlackChannelHistory,
  resolveSlackThreadHistory,
  type SlackThreadStarter,
} from "../thread.js";
import { isTransientSlackApiError } from "../transient-api-error.js";
import { resolveSlackUserMentions } from "./prepare-content.js";
import { isSlackThreadAuthorCurrentBot } from "./prepare-thread-context-root.js";
import { watchSlackRoomHistory } from "./room-history-edits.js";
import { resolveSlackTimestampMs } from "./timestamp.js";

const SLACK_HISTORY_MEDIA_MAX_ATTACHMENTS = 4;
const SLACK_HISTORY_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const SLACK_HISTORY_MEDIA_IDLE_TIMEOUT_MS = 1_000;
const SLACK_HISTORY_MEDIA_TOTAL_TIMEOUT_MS = 3_000;
const loadSlackMediaModule = createLazyRuntimeModule(() => import("../media.js"));

export async function resolveSlackRoomHistory(params: {
  ctx: SlackMonitorContext;
  message: SlackMessageEvent;
  threadTs?: string;
  oldest?: string;
  excludedMessageIds: ReadonlySet<string>;
  allowFromLower: string[];
  contextVisibilityMode: ContextVisibilityMode;
  eventScope?: SlackEventScope;
  assertCurrent: () => void;
  abortSignal?: AbortSignal;
  retainedHistory?: readonly HistoryEntry[];
}): Promise<HistoryEntry[]> {
  if (params.ctx.historyLimit <= 0 || !params.message.ts) {
    return [];
  }
  using edits = watchSlackRoomHistory(params.ctx, params.message.channel, params.eventScope);
  const clearSelection = () => edits.select([]);
  const warnOmission = (reason: string) => {
    clearSelection();
    params.ctx.logger.warn(
      {
        accountId: params.ctx.accountId,
        teamId: params.eventScope?.teamId ?? params.ctx.teamId,
        channelId: params.message.channel,
        threadTs: params.threadTs,
        reason,
      },
      "Slack automatic history omitted",
    );
  };
  let recoveredMessages: SlackThreadStarter[] | undefined;
  const entriesByMessage = new WeakMap<SlackThreadStarter, HistoryEntry>();
  const selectCandidates = (messages: readonly SlackThreadStarter[]) => {
    const candidates = messages
      .filter(
        (message) => !isSlackThreadAuthorCurrentBot({ identity: params.ctx, author: message }),
      )
      .map((message) => {
        let entry = entriesByMessage.get(message);
        if (!entry) {
          entry = {
            sender: message.userId ?? `Bot (${message.botId ?? "unknown"})`,
            body: message.text,
            timestamp: resolveSlackTimestampMs(message.ts),
            messageId: message.ts,
          };
          entriesByMessage.set(message, entry);
          edits.track(entry, message.userId ?? message.botId, message.editedTs);
        }
        return { message, entry };
      });
    edits.select(candidates.map(({ entry }) => entry));
    return candidates;
  };
  params.abortSignal?.addEventListener("abort", clearSelection, { once: true });
  try {
    params.assertCurrent();
    const request = {
      channelId: params.message.channel,
      client: params.eventScope?.client ?? params.ctx.app.client,
      currentMessageTs: params.message.ts,
      oldest: params.oldest,
      excludedMessageIds: params.excludedMessageIds,
      limit: Math.max(DEFAULT_GROUP_HISTORY_LIMIT, params.ctx.historyLimit),
      assertCurrent: params.assertCurrent,
    };
    let canRetainHistory = false;
    const messages = params.threadTs
      ? await resolveSlackThreadHistory({
          ...request,
          threadTs: params.threadTs,
          onRetained: selectCandidates,
          onOmission: (reason, recoverable) => {
            canRetainHistory = recoverable;
            warnOmission(reason);
          },
        })
      : await resolveSlackChannelHistory(request);
    params.assertCurrent();
    if (canRetainHistory && params.retainedHistory) {
      return params.retainedHistory.filter(
        (entry) => entry.messageId !== (params.threadTs ?? params.message.thread_ts),
      );
    }
    recoveredMessages = messages;
    const history = selectCandidates(messages);
    const userIds = [
      ...new Set(history.flatMap(({ message }) => (message.userId ? [message.userId] : []))),
    ];
    const users = await runTasksWithConcurrency({
      tasks: userIds.map((userId) => async () => {
        params.assertCurrent();
        const user = await params.ctx.resolveUserName(userId, params.eventScope);
        params.assertCurrent();
        return [userId, user] as const;
      }),
      limit: 4,
      errorMode: "stop",
    });
    if (users.hasError) {
      throw users.firstError;
    }
    const userNames = new Map(users.results);
    const permitted: typeof history = [];
    for (const { message, entry } of history) {
      const user = message.userId ? userNames.get(message.userId) : undefined;
      params.assertCurrent();
      const senderAllowed = resolveSlackUserAllowed({
        allowList: params.allowFromLower,
        teamId: params.eventScope?.teamId ?? params.ctx.teamId,
        userId: message.userId ?? message.botId,
        userName: user?.name,
        allowNameMatching: params.ctx.allowNameMatching,
      });
      if (
        !shouldIncludeSupplementalContext({
          mode: params.contextVisibilityMode,
          kind: "history",
          senderAllowed,
        })
      ) {
        continue;
      }
      entry.sender = user?.name ?? entry.sender;
      permitted.push({ message, entry });
    }
    const selected = permitted.slice(-params.ctx.historyLimit);
    const entries = selected.map(({ entry }) => entry);
    edits.select(entries);
    const resolveHistoryMedia = createSlackHistoryMediaResolver(params);
    for (const { message, entry } of selected) {
      const media = params.retainedHistory
        ? (params.retainedHistory.find((entry) => entry.messageId === message.ts)?.media ?? [])
        : await toInboundMediaFactsWithMetadata(await resolveHistoryMedia(message), {
            kind: "image",
            messageId: message.ts,
          });
      params.assertCurrent();
      const { render } = await resolveSlackUserMentions([message.text], (id) =>
        params.ctx.resolveUserName(id, params.eventScope, "cache-only"),
      );
      params.assertCurrent();
      if (entry.body === message.text) {
        entry.body = render(message.text);
      }
      if (media.length) {
        entry.media = media;
      }
    }
    return entries;
  } catch (error) {
    warnOmission(formatErrorMessage(error));
    if (params.retainedHistory && isTransientSlackApiError(error)) {
      params.assertCurrent();
      return params.retainedHistory.flatMap((entry) => {
        if (entry.messageId === (params.threadTs ?? params.message.thread_ts)) {
          return [];
        }
        if (!recoveredMessages) {
          return [entry];
        }
        const currentMessage = recoveredMessages.find((message) => message.ts === entry.messageId);
        return currentMessage
          ? [{ ...entry, body: entriesByMessage.get(currentMessage)?.body ?? currentMessage.text }]
          : [];
      });
    }
    return [];
  } finally {
    params.abortSignal?.removeEventListener("abort", clearSelection);
  }
}

export function createSlackHistoryMediaResolver(params: {
  ctx: SlackMonitorContext;
  eventScope?: SlackEventScope;
  assertCurrent?: () => void;
  abortSignal?: AbortSignal;
}) {
  let mediaRemaining = SLACK_HISTORY_MEDIA_MAX_ATTACHMENTS;
  return async (message: SlackThreadStarter) => {
    if (mediaRemaining <= 0) {
      return [];
    }
    const { ctx, eventScope, assertCurrent, abortSignal } = params;
    const files = sliceSlackImageFileCandidates(message.files, mediaRemaining);
    const attachments: SlackAttachment[] = [];
    let remaining = Math.max(0, mediaRemaining - files.length);
    if (remaining > 0 && message.attachments?.length) {
      for (const attachment of message.attachments) {
        if (attachment.is_share !== true) {
          continue;
        }
        const hasImageUrl = Boolean(normalizeOptionalString(attachment.image_url));
        const attachmentFiles = sliceSlackImageFileCandidates(
          attachment.files,
          remaining - (hasImageUrl ? 1 : 0),
        );
        if (!hasImageUrl && attachmentFiles.length === 0) {
          continue;
        }
        attachments.push({ ...attachment, files: attachmentFiles });
        remaining -= (hasImageUrl ? 1 : 0) + attachmentFiles.length;
        if (remaining <= 0) {
          break;
        }
      }
    }
    mediaRemaining = remaining;
    if (files.length === 0 && attachments.length === 0) {
      return [];
    }
    const { resolveSlackAttachmentContent } = await loadSlackMediaModule();
    const content = await resolveSlackAttachmentContent({
      files,
      attachments,
      client: eventScope?.client ?? ctx.app.client,
      token: ctx.botToken,
      maxBytes: Math.min(ctx.mediaLimit.maxBytes, SLACK_HISTORY_MEDIA_MAX_BYTES),
      readIdleTimeoutMs: SLACK_HISTORY_MEDIA_IDLE_TIMEOUT_MS,
      totalTimeoutMs: SLACK_HISTORY_MEDIA_TOTAL_TIMEOUT_MS,
      assertCurrent,
      abortSignal,
    });
    return content?.media ?? [];
  };
}

function isSlackImageFileCandidate(file: SlackFile): boolean {
  return Boolean(
    normalizeMimeType(file.mimetype)?.startsWith("image/") ||
    mimeTypeFromFilePath(file.name)?.startsWith("image/"),
  );
}

function sliceSlackImageFileCandidates(files: SlackFile[] | undefined, limit: number): SlackFile[] {
  if (limit <= 0 || !files?.length) {
    return [];
  }
  return files.filter(isSlackImageFileCandidate).slice(0, limit);
}

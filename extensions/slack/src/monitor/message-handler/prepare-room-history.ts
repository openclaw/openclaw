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
import { isSlackThreadAuthorCurrentBot } from "./prepare-thread-context-root.js";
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
}): Promise<HistoryEntry[]> {
  if (params.ctx.historyLimit <= 0 || !params.message.ts) {
    return [];
  }
  const warnOmission = (reason: string) => {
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
    const messages = params.threadTs
      ? await resolveSlackThreadHistory({
          ...request,
          threadTs: params.threadTs,
          onOmission: warnOmission,
        })
      : await resolveSlackChannelHistory(request);
    params.assertCurrent();
    const history = messages.filter(
      (message) => !isSlackThreadAuthorCurrentBot({ identity: params.ctx, author: message }),
    );
    const selectHistory = (userNames?: ReadonlyMap<string, string | undefined>) =>
      history
        .filter((message) =>
          shouldIncludeSupplementalContext({
            mode: params.contextVisibilityMode,
            kind: "history",
            senderAllowed: resolveSlackUserAllowed({
              allowList: params.allowFromLower,
              teamId: params.eventScope?.teamId ?? params.ctx.teamId,
              userId: message.userId ?? message.botId,
              userName: message.userId ? userNames?.get(message.userId) : undefined,
              allowNameMatching: params.ctx.allowNameMatching,
            }),
          }),
        )
        .slice(-params.ctx.historyLimit);
    // Only resolve names before selection when a name can affect visibility.
    const namesAffectVisibility =
      params.ctx.allowNameMatching &&
      !shouldIncludeSupplementalContext({
        mode: params.contextVisibilityMode,
        kind: "history",
        senderAllowed: false,
      });
    const selected = namesAffectVisibility ? undefined : selectHistory();
    const userIds = [
      ...new Set(
        (selected ?? history).flatMap((message) => (message.userId ? [message.userId] : [])),
      ),
    ];
    // Keep the thread-history lookup bound and drain admitted readers before omission.
    const users = await runTasksWithConcurrency({
      tasks: userIds.map((userId) => async () => {
        params.assertCurrent();
        const { name } = await params.ctx.resolveUserName(userId, params.eventScope);
        params.assertCurrent();
        return [userId, name] as const;
      }),
      limit: 4,
      errorMode: "stop",
    });
    if (users.hasError) {
      throw users.firstError;
    }
    params.assertCurrent();
    const userNames = new Map(users.results);
    async function resolveSlackHistoryMedia(message: SlackThreadStarter, maxAttachments: number) {
      const { ctx, eventScope, assertCurrent, abortSignal } = params;
      const files = sliceSlackImageFileCandidates(message.files, maxAttachments);
      const attachments: SlackAttachment[] = [];
      let remaining = Math.max(0, maxAttachments - files.length);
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
      if (files.length === 0 && attachments.length === 0) {
        return { media: [], attempted: 0 };
      }
      const { resolveSlackAttachmentContent } = await loadSlackMediaModule();
      const content = await resolveSlackAttachmentContent({
        files,
        attachments,
        client: eventScope?.client ?? ctx.app.client,
        token: ctx.botToken,
        maxBytes: Math.min(ctx.mediaMaxBytes, SLACK_HISTORY_MEDIA_MAX_BYTES),
        readIdleTimeoutMs: SLACK_HISTORY_MEDIA_IDLE_TIMEOUT_MS,
        totalTimeoutMs: SLACK_HISTORY_MEDIA_TOTAL_TIMEOUT_MS,
        assertCurrent,
        abortSignal,
      });
      return {
        media: await toInboundMediaFactsWithMetadata(content?.media, {
          kind: "image",
          messageId: message.ts,
        }),
        attempted: maxAttachments - remaining,
      };
    }
    const entries: HistoryEntry[] = [];
    let mediaRemaining = SLACK_HISTORY_MEDIA_MAX_ATTACHMENTS;
    for (const message of selected ?? selectHistory(userNames)) {
      const name = message.userId ? userNames.get(message.userId) : undefined;
      // Keep media on the same native snapshot as text, including edits and deletions.
      const { media, attempted } =
        mediaRemaining > 0 && (message.files?.length || message.attachments?.length)
          ? await resolveSlackHistoryMedia(message, mediaRemaining)
          : { media: [], attempted: 0 };
      params.assertCurrent();
      mediaRemaining -= attempted;
      entries.push({
        sender: name ?? message.userId ?? `Bot (${message.botId ?? "unknown"})`,
        body: message.text,
        timestamp: resolveSlackTimestampMs(message.ts),
        messageId: message.ts,
        ...(media.length > 0 ? { media } : {}),
      });
    }
    return entries;
  } catch (error) {
    warnOmission(formatErrorMessage(error));
    return [];
  }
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

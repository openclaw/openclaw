import type { WebClient as SlackWebClient } from "@slack/web-api";
import { formatInboundMediaUnavailableText } from "openclaw/plugin-sdk/channel-inbound";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  formatChannelMediaLimitExceeded,
  type ChannelMediaLimit,
} from "openclaw/plugin-sdk/media-store";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { formatSlackFileReference } from "../../file-reference.js";
import { slackBatch, type SlackFile, type SlackMessageEvent } from "../../types.js";
import { resolveSlackMessageText } from "../block-text.js";
import { resolveSlackCommandSource } from "../commands.js";
import type { SlackMediaResult } from "../media-types.js";
import type { SlackThreadStarter } from "../thread.js";

const SLACK_MENTION_RESOLUTION_CONCURRENCY = 4;
const SLACK_MENTION_RESOLUTION_MAX_LOOKUPS_PER_MESSAGE = 20;
const SLACK_USER_MENTION_RE = /<@([A-Z0-9]+)(?:\|[^>]+)?>/gi;
const MAX_SLACK_UNAVAILABLE_FILE_TEXT_CHARS = 2000;

const loadSlackMediaModule = createLazyRuntimeModule(() => import("../media.js"));

export function formatSlackUnavailableMedia(params: {
  body: string;
  files?: (SlackFile & { reason: string })[];
  unavailableMediaCount: number;
  prependUnavailable?: boolean;
}): string {
  let fileReferences = params.files
    ?.map((file) => `${formatSlackFileReference(file)} unavailable (${file.reason})`)
    .join(", ");
  if (fileReferences && fileReferences.length > MAX_SLACK_UNAVAILABLE_FILE_TEXT_CHARS) {
    fileReferences = `${truncateUtf16Safe(fileReferences, MAX_SLACK_UNAVAILABLE_FILE_TEXT_CHARS)}; … (file references truncated)`;
  }
  const fileBlock = fileReferences ? `[Slack file: ${fileReferences}]` : undefined;
  const body = [params.body, fileBlock].filter(Boolean).join("\n");
  if (params.unavailableMediaCount === 0) {
    return body;
  }
  const notice = `[slack ${
    params.unavailableMediaCount > 1 ? `${params.unavailableMediaCount} attachments` : "attachment"
  } unavailable]`;
  return params.prependUnavailable
    ? [notice, fileBlock, params.body].filter(Boolean).join("\n")
    : formatInboundMediaUnavailableText({ body, notice });
}

function collectUniqueSlackMentionIds(texts: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  for (const text of texts) {
    if (!text) {
      continue;
    }
    for (const match of text.matchAll(SLACK_USER_MENTION_RE)) {
      const userId = match[1];
      if (userId) {
        seen.add(userId);
      }
    }
  }
  return [...seen];
}

type ResolveUserName = (userId: string) => Promise<{ name?: string }>;

export async function resolveSlackMessageContent(params: {
  message: SlackMessageEvent;
  isThreadReply: boolean;
  threadStarter: SlackThreadStarter | null;
  isBotMessage: boolean;
  botToken: string;
  client?: SlackWebClient;
  mediaLimit: ChannelMediaLimit;
  resolveUserName?: ResolveUserName;
  preloadedMedia?: ReadonlyMap<SlackFile, SlackMediaResult>;
}) {
  let ownFiles = params.message.files;
  const { isThreadReply, threadStarter } = params;
  if (isThreadReply && ownFiles?.length && threadStarter?.files?.length) {
    const starterFileIds = new Set(threadStarter.files.map((file) => file.id));
    const filtered = ownFiles.filter((file) => !file.id || !starterFileIds.has(file.id));
    ownFiles = filtered.length > 0 ? filtered : undefined;
  }

  const attachmentContent =
    ownFiles?.length || params.message.attachments?.length
      ? await loadSlackMediaModule().then(({ resolveSlackAttachmentContent }) =>
          resolveSlackAttachmentContent({
            files: ownFiles,
            attachments: params.message.attachments,
            client: params.client,
            token: params.botToken,
            maxBytes: params.mediaLimit.maxBytes,
            overLimitReason: formatChannelMediaLimitExceeded(params.mediaLimit),
            preloadedMedia: params.preloadedMedia,
          }),
        )
      : null;

  const effectiveDirectMedia = attachmentContent?.media.length ? attachmentContent.media : null;
  const mediaPlaceholder = effectiveDirectMedia?.map((item) => item.placeholder).join(" ");

  const forwards = attachmentContent?.textByAttachment;
  const batch = params.message[slackBatch];
  const collectTextParts = (message: SlackMessageEvent) => {
    const parts = message[slackBatch];
    const textParts =
      parts && forwards?.size
        ? parts.flatMap(({ text, attachments }) => [
            text,
            attachments
              ?.map((attachment) => forwards.get(attachment))
              .filter(Boolean)
              .join("\n\n"),
          ])
        : [resolveSlackMessageText(message), forwards && [...forwards.values()].join("\n\n")];
    textParts.push(
      params.isBotMessage
        ? (message.attachments ?? [])
            .filter((attachment) => attachment.is_share !== true)
            .map(
              (attachment) =>
                normalizeOptionalString(attachment.text) ??
                normalizeOptionalString(attachment.fallback),
            )
            .filter(Boolean)
            .join("\n") || undefined
        : undefined,
    );
    return textParts;
  };
  const textParts = collectTextParts(params.message);
  const { renderedMentions, render } = await resolveSlackUserMentions(
    textParts,
    params.resolveUserName,
  );
  const commandSource = resolveSlackCommandSource(
    normalizeOptionalString(params.message.text) ?? "",
    renderedMentions,
  );
  const commandSourceText = commandSource.text;

  const formatBody = (parts: Array<string | undefined>) =>
    formatSlackUnavailableMedia({
      body: [...parts.map(render), mediaPlaceholder].filter(Boolean).join("\n"),
      files: attachmentContent?.files,
      unavailableMediaCount: attachmentContent?.unavailableMediaCount ?? 0,
    });
  const rawBody = formatBody(textParts);
  const mentionStripPatterns = [...renderedMentions.values()].flatMap((rendered) =>
    rendered ? [rendered] : [],
  );
  const queuedMessage = batch?.some((part) => part.isWithdrawn)
    ? {
        original: rawBody,
        read: async (signal: AbortSignal) => {
          signal.throwIfAborted();
          const remaining = batch.filter((part) => !part.isWithdrawn?.());
          if (remaining.length === batch.length) {
            return undefined;
          }
          return formatBody(
            collectTextParts({
              ...params.message,
              text: remaining
                .map((part) => part.text)
                .filter(Boolean)
                .join("\n"),
              attachments: remaining.flatMap((part) => part.attachments ?? []),
              [slackBatch]: remaining,
            }),
          );
        },
      }
    : undefined;
  return rawBody
    ? {
        rawBody,
        effectiveDirectMedia,
        commandSourceText,
        commandSource,
        mentionStripPatterns,
        queuedMessage,
      }
    : null;
}

export async function resolveSlackUserMentions(
  textParts: Array<string | undefined>,
  resolveUserName?: ResolveUserName,
) {
  const renderedMentions = new Map<string, string | null>();
  if (resolveUserName) {
    const mentionIds = collectUniqueSlackMentionIds(textParts);
    const lookupIds = mentionIds.slice(0, SLACK_MENTION_RESOLUTION_MAX_LOOKUPS_PER_MESSAGE);
    const skippedLookups = mentionIds.length - lookupIds.length;
    if (skippedLookups > 0) {
      logVerbose(
        `slack: skipping ${skippedLookups} mention lookup(s) beyond per-message cap (${SLACK_MENTION_RESOLUTION_MAX_LOOKUPS_PER_MESSAGE})`,
      );
    }
    const { results } = await runTasksWithConcurrency({
      tasks: lookupIds.map((userId) => async () => {
        const user = await resolveUserName(userId);
        const renderedName = normalizeOptionalString(user?.name);
        return { userId, rendered: renderedName ? `<@${userId}> (${renderedName})` : null };
      }),
      limit: SLACK_MENTION_RESOLUTION_CONCURRENCY,
    });
    for (const result of results) {
      if (!result) {
        continue;
      }
      renderedMentions.set(result.userId, result.rendered);
    }
  }

  return {
    renderedMentions,
    render: (text = "") =>
      renderedMentions.size ? resolveSlackCommandSource(text, renderedMentions).text : text,
  };
}

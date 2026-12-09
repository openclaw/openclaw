import type { WebClient as SlackWebClient } from "@slack/web-api";
import { formatInboundMediaUnavailableText } from "openclaw/plugin-sdk/channel-inbound";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { formatSlackFileReference } from "../../file-reference.js";
import type { SlackFile, SlackMessageEvent } from "../../types.js";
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

function renderSlackUserMentions(
  text: string | undefined,
  renderedMentions: ReadonlyMap<string, string | null>,
): string | undefined {
  if (!text || renderedMentions.size === 0) {
    return text;
  }
  return resolveSlackCommandSource(text, renderedMentions).text;
}

async function resolveSlackMessageMentions(
  textParts: Array<string | undefined>,
  resolveUserName?: (userId: string) => Promise<{ name?: string }>,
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

  return renderedMentions;
}

export async function renderSlackMessageText(
  text: string,
  resolveUserName?: (userId: string) => Promise<{ name?: string }>,
): Promise<string> {
  const renderedMentions = await resolveSlackMessageMentions([text], resolveUserName);
  return renderSlackUserMentions(text, renderedMentions) ?? "";
}

export async function resolveSlackMessageContent(params: {
  message: SlackMessageEvent;
  isThreadReply: boolean;
  threadStarter: SlackThreadStarter | null;
  isBotMessage: boolean;
  botToken: string;
  client?: SlackWebClient;
  mediaMaxBytes: number;
  resolveUserName?: (userId: string) => Promise<{ name?: string }>;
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
            maxBytes: params.mediaMaxBytes,
            preloadedMedia: params.preloadedMedia,
          }),
        )
      : null;

  const effectiveDirectMedia = attachmentContent?.media.length ? attachmentContent.media : null;
  const mediaPlaceholder = effectiveDirectMedia?.map((item) => item.placeholder).join(" ");

  let botAttachmentText: string | undefined;
  if (params.isBotMessage) {
    botAttachmentText =
      (params.message.attachments ?? [])
        .filter((attachment) => attachment.is_share !== true)
        .map(
          (attachment) =>
            normalizeOptionalString(attachment.text) ??
            normalizeOptionalString(attachment.fallback),
        )
        .filter(Boolean)
        .join("\n") || undefined;
  }

  const primaryText = resolveSlackMessageText(params.message);
  const textParts = [primaryText, attachmentContent?.text, botAttachmentText];
  const renderedMentions = await resolveSlackMessageMentions(textParts, params.resolveUserName);

  const commandSource = resolveSlackCommandSource(
    normalizeOptionalString(params.message.text) ?? "",
    renderedMentions,
  );
  const commandSourceText = commandSource.text;

  const supplementalText = [attachmentContent?.text, botAttachmentText].map((text) =>
    renderSlackUserMentions(text, renderedMentions),
  );
  const composeBody = (text: string | undefined) =>
    formatSlackUnavailableMedia({
      body: [text, ...supplementalText, mediaPlaceholder].filter(Boolean).join("\n"),
      files: attachmentContent?.files,
      unavailableMediaCount: attachmentContent?.unavailableMediaCount ?? 0,
    });
  const rawBody = composeBody(renderSlackUserMentions(primaryText, renderedMentions));
  const renderRawBody = async (text: string, abortSignal: AbortSignal) => {
    abortSignal.throwIfAborted();
    const resolveUserName = params.resolveUserName;
    const rendered = await renderSlackMessageText(
      text,
      resolveUserName
        ? (userId) => {
            abortSignal.throwIfAborted();
            return resolveUserName(userId);
          }
        : undefined,
    );
    return composeBody(rendered);
  };
  const mentionStripPatterns = [...renderedMentions.values()].flatMap((rendered) =>
    rendered ? [rendered] : [],
  );
  return rawBody
    ? {
        rawBody,
        renderRawBody,
        effectiveDirectMedia,
        commandSourceText,
        commandSource,
        mentionStripPatterns,
      }
    : null;
}

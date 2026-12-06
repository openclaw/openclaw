import {
  createChannelCommandSource,
  replaceChannelCommandSource,
  trimChannelCommandSource,
  type ChannelCommandSource,
} from "openclaw/plugin-sdk/channel-inbound";
import { decodeHtmlEntities } from "openclaw/plugin-sdk/html-entity-runtime";

export function htmlCommandSourceToPlainText(source: ChannelCommandSource): ChannelCommandSource {
  let result = replaceChannelCommandSource(source, /<[^>]*>/g, () => " ");
  result = replaceChannelCommandSource(
    result,
    /&(?:#[xX][\da-fA-F]+;?|#\d+;?|[A-Za-z][A-Za-z\d]*;?)/g,
    (match) => decodeHtmlEntities(match[0]),
  );
  result = replaceChannelCommandSource(result, /\u00a0/g, () => " ");
  return trimChannelCommandSource(replaceChannelCommandSource(result, /\s+/g, () => " "));
}

export function htmlToPlainText(html: string): string {
  return htmlCommandSourceToPlainText(createChannelCommandSource(html)).text;
}

/**
 * Content of the first `<p ...>` whose opening tag contains `attribute`, up to the next
 * `</p>`, matching `/<p[^>]*ATTRIBUTE[^>]*>(.*?)<\/p>/is`. Opening tags, attribute
 * matches and `>` positions are all visited in one forward pass.
 */
function findParagraphContent(html: string, attribute: RegExp): string | undefined {
  const attributes = Array.from(html.matchAll(attribute), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  let nextAttribute = 0;
  let tagEnd = -1;
  for (const open of html.matchAll(/<p/gi)) {
    const afterOpen = open.index + open[0].length;
    if (tagEnd < afterOpen) {
      tagEnd = html.indexOf(">", afterOpen);
      if (tagEnd < 0) {
        return undefined;
      }
    }
    while (nextAttribute < attributes.length && attributes[nextAttribute]!.start < afterOpen) {
      nextAttribute += 1;
    }
    const match = attributes[nextAttribute];
    if (match && match.end <= tagEnd) {
      const close = /<\/p>/gi;
      close.lastIndex = tagEnd + 1;
      const closeMatch = close.exec(html);
      return closeMatch ? html.slice(tagEnd + 1, closeMatch.index) : undefined;
    }
  }
  return undefined;
}

/**
 * Extract quote info from MS Teams HTML reply attachments.
 * Teams wraps quoted content in a blockquote with itemtype="http://schema.skype.com/Reply".
 */
export function extractMSTeamsQuoteInfo(
  attachments: Array<{ contentType?: string | null; content?: unknown }>,
) {
  for (const att of attachments) {
    // Content may be a plain string or an object with .text/.body (e.g. Adaptive Card payloads).
    let content = "";
    if (typeof att.content === "string") {
      content = att.content;
    } else if (typeof att.content === "object" && att.content !== null) {
      const record = att.content as Record<string, unknown>;
      content =
        typeof record.text === "string"
          ? record.text
          : typeof record.body === "string"
            ? record.body
            : "";
    }
    if (!content) {
      continue;
    }

    if (!content.includes("http://schema.skype.com/Reply")) {
      continue;
    }

    const senderMatch = /<strong[^>]*itemprop=["']mri["'][^>]*>(.*?)<\/strong>/i.exec(content);
    const sender = senderMatch?.[1] ? htmlToPlainText(senderMatch[1]) : undefined;

    // Extract body from <p itemprop="copy"> (full quoted text) and fall back to
    // <p itemprop="preview"> — the truncated snippet Teams actually sends for
    // quote replies. Prefer `copy` when both are present.
    const bodyHtml =
      findParagraphContent(content, /itemprop=["']copy["']/gi) ??
      findParagraphContent(content, /itemprop=["']preview["']/gi);
    const body = bodyHtml ? htmlToPlainText(bodyHtml) : undefined;

    // Capture the blockquote `itemid` (the quoted message's Teams id) so callers
    // can fetch the complete message text via Graph when only a preview snippet
    // is available.
    const idMatch = /<blockquote[^>]*\bitemid=["']([^"']+)["'][^>]*>/is.exec(content);
    const id = idMatch?.[1]?.trim() || undefined;

    if (body) {
      return { sender: sender ?? "unknown", body, ...(id ? { id } : {}) };
    }
  }
  return undefined;
}

type MentionableActivity = {
  recipient?: { id?: string } | null;
  entities?: Array<{
    type?: string;
    text?: string;
    mentioned?: { id?: string };
  }> | null;
};

export function normalizeMSTeamsConversationId(raw: string): string {
  return raw.split(";")[0] ?? raw;
}

export function extractMSTeamsConversationMessageId(raw: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const match = /(?:^|;)messageid=([^;]+)/i.exec(raw);
  const value = match?.[1]?.trim() ?? "";
  return value || undefined;
}

export function parseMSTeamsActivityTimestamp(value: unknown): Date | undefined {
  if (!value) {
    return undefined;
  }
  if (value instanceof Date) {
    return value;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function stripMSTeamsMentionTags(text: string): string {
  // Teams wraps mentions in <at>...</at> tags
  return text.replace(/<at[^>]*>.*?<\/at>/gi, "").trim();
}

export function normalizeMSTeamsCommandSource(
  text: string,
  activity: MentionableActivity,
  options: { preserveHtml?: boolean } = {},
): ChannelCommandSource {
  const normalizeTag = (tag: string) =>
    tag.trim().replace(/<\/?at\b/gi, (delimiter) => delimiter.toLowerCase());
  const botId = activity.recipient?.id;
  const botMentions = new Map<string, boolean>();
  for (const entity of activity.entities ?? []) {
    if (entity.type !== "mention" || typeof entity.text !== "string") {
      continue;
    }
    const tag = normalizeTag(entity.text);
    const isBot = Boolean(botId && entity.mentioned?.id === botId);
    botMentions.set(tag, isBot && botMentions.get(tag) !== false);
  }
  return trimChannelCommandSource(
    replaceChannelCommandSource(
      createChannelCommandSource(text),
      /<at\b[^>]*>([\s\S]*?)<\/at\s*>/gi,
      (match) => {
        const [tag, label] = match;
        if (botMentions.get(normalizeTag(tag))) {
          return options.preserveHtml ? " " : "";
        }
        const displayName = htmlToPlainText(label!);
        const rendered = displayName ? `@${options.preserveHtml ? label : displayName}` : "";
        return createChannelCommandSource(rendered, [{ start: 0, end: rendered.length }]);
      },
    ),
  );
}

export function wasMSTeamsBotMentioned(activity: MentionableActivity): boolean {
  const botId = activity.recipient?.id;
  if (!botId) {
    return false;
  }
  const entities = activity.entities ?? [];
  return entities.some((e) => e.type === "mention" && e.mentioned?.id === botId);
}

export function normalizeMSTeamsMentionTags(
  text: string,
  activity: MentionableActivity,
  options: { preserveHtml?: boolean } = {},
): string {
  return normalizeMSTeamsCommandSource(text, activity, options).text;
}

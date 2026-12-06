import { ComponentType } from "discord-api-types/v10";
import {
  createChannelCommandSource,
  joinChannelCommandSources,
  replaceChannelCommandSource,
  type ChannelCommandSource,
} from "openclaw/plugin-sdk/channel-inbound";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCodeRegions, isInsideCode } from "openclaw/plugin-sdk/text-chunking";
import type { Message } from "../internal/discord.js";
import {
  formatDiscordSnapshotAuthor,
  normalizeDiscordMessageSnapshots,
  resolveDiscordMessageSnapshots,
  resolveDiscordMessageStickers,
  resolveDiscordReferencedForwardMessage,
  type DiscordSnapshotMessage,
} from "./message-forwarded.js";
import { formatDiscordMediaText } from "./message-media.js";

export function resolveDiscordMessageText(
  message: Message,
  options?: { includeForwarded?: boolean },
): string {
  const baseText = resolveDiscordMessageCommandSource(message).text;
  if (!options?.includeForwarded) {
    return baseText;
  }
  const forwardedText = resolveDiscordForwardedMessagesText(message);
  return [baseText, forwardedText].filter(Boolean).join("\n");
}

export function resolveDiscordMessageMentionDocuments(message: Message): string[] {
  const content = typeof message.content === "string" ? message.content : "";
  if (content.trim()) {
    return [content];
  }
  const embedDocuments = (message.embeds ?? []).flatMap(({ title, description }) =>
    [title, description].filter(
      (value): value is string => typeof value === "string" && Boolean(value.trim()),
    ),
  );
  if (embedDocuments.length > 0) {
    return embedDocuments;
  }
  const componentDocuments: string[] = [];
  collectDiscordTextDisplayDocuments(message.components, componentDocuments);
  return componentDocuments;
}

export function resolveDiscordMessageBatchText(
  messages: readonly Message[],
  options: { includeForwarded: boolean },
): string {
  return messages
    .map((message) => resolveDiscordMessageText(message, options))
    .filter(Boolean)
    .join("\n");
}

/** Adds native media text only for history surfaces that cannot carry structured facts. */
export function resolveDiscordMessageHistoryText(
  message: Message,
  options?: { includeForwarded?: boolean },
): string {
  return formatDiscordMessageHistoryText(message, resolveDiscordMessageText(message, options));
}

export function formatDiscordMessageHistoryText(message: Message, text: string): string {
  const mediaText = formatDiscordMediaText({
    attachments: message.attachments,
    stickers: resolveDiscordMessageStickers(message),
  });
  return [text, mediaText].filter(Boolean).join("\n");
}

export function resolveDiscordMessageCommandSource(message: Message): ChannelCommandSource {
  const text = resolveDiscordMessageMentionDocuments(message)
    .map((part) => part.trim())
    .join("\n");
  const source = createChannelCommandSource(text);
  const mentions = message.mentionedUsers ?? [];
  if (!Array.isArray(mentions) || mentions.length === 0) {
    return source;
  }
  const codeRegions = findCodeRegions(text);
  return replaceChannelCommandSource(source, /<@!?(\d+)>/g, (match) => {
    if (isInsideCode(match.index, codeRegions)) {
      return match[0];
    }
    const user = mentions.find((entry) => entry.id === match[1]);
    const rendered = user ? `@${user.globalName || user.username || user.id}` : match[0];
    return createChannelCommandSource(rendered, [{ start: 0, end: rendered.length }]);
  });
}

export function resolveDiscordMessageBatchCommandSource(
  messages: readonly Message[],
): ChannelCommandSource {
  return joinChannelCommandSources(
    messages.map(resolveDiscordMessageCommandSource).filter((source) => source.text),
    "\n",
  );
}

function resolveDiscordForwardedMessagesText(message: Message): string {
  const snapshots = resolveDiscordMessageSnapshots(message);
  if (snapshots.length > 0) {
    return resolveDiscordForwardedMessagesTextFromSnapshots(snapshots);
  }
  const referencedForward = resolveDiscordReferencedForwardMessage(message);
  if (!referencedForward) {
    return "";
  }
  return formatDiscordForwardedMessageBlock(
    resolveDiscordMessageHistoryText(referencedForward),
    referencedForward.author,
  );
}

function extractDiscordComponentsV2Text(components: unknown): string {
  const parts: string[] = [];
  collectDiscordTextDisplayDocuments(components, parts);
  return parts.map((part) => part.trim()).join("\n");
}

function collectDiscordTextDisplayDocuments(value: unknown, parts: string[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectDiscordTextDisplayDocuments(entry, parts);
    }
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  const component = value as {
    type?: unknown;
    content?: unknown;
    components?: unknown;
    component?: unknown;
  };
  if (
    component.type === ComponentType.TextDisplay &&
    typeof component.content === "string" &&
    component.content.trim()
  ) {
    parts.push(component.content);
  }
  collectDiscordTextDisplayDocuments(component.components, parts);
  collectDiscordTextDisplayDocuments(component.component, parts);
}

function resolveDiscordForwardedMessagesTextFromSnapshots(
  snapshots: ReturnType<typeof normalizeDiscordMessageSnapshots>,
): string {
  return snapshots
    .map(({ message }) =>
      message
        ? formatDiscordForwardedMessageBlock(resolveDiscordRawMessageText(message), message.author)
        : "",
    )
    .filter(Boolean)
    .join("\n\n");
}

function formatDiscordForwardedMessageBlock(
  text: string,
  author: DiscordSnapshotMessage["author"],
): string {
  if (!text) {
    return "";
  }
  const authorLabel = formatDiscordSnapshotAuthor(author);
  const heading = authorLabel ? `[Forwarded message from ${authorLabel}]` : "[Forwarded message]";
  return `${heading}\n${text}`;
}

/** Single owner for raw Discord message payloads (REST fetches and forwarded snapshots). */
export function resolveDiscordRawMessageText(
  message: DiscordSnapshotMessage & { message_snapshots?: unknown },
): string {
  const content = normalizeOptionalString(message.content) ?? "";
  const mediaText = formatDiscordMediaText({
    attachments: message.attachments ?? undefined,
    stickers: resolveDiscordMessageStickers(message),
  });
  const text =
    content ||
    (message.embeds ?? [])
      .flatMap(({ title, description }) => [
        normalizeOptionalString(title),
        normalizeOptionalString(description),
      ])
      .filter(Boolean)
      .join("\n") ||
    extractDiscordComponentsV2Text(message.components) ||
    resolveDiscordForwardedMessagesTextFromSnapshots(
      normalizeDiscordMessageSnapshots(message.message_snapshots),
    );
  return [text, mediaText].filter(Boolean).join("\n");
}

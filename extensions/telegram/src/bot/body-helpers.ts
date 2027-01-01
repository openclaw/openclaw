import type { Chat, Message, RichBlock, RichBlockCaption, RichText } from "grammy/types";
import {
  createChannelCommandSource,
  joinChannelCommandSources,
  projectChannelCommandText,
  replaceChannelCommandSource,
  trimChannelCommandSource,
  type ChannelCommandSource,
  type CommandSourceRange,
  type ChannelInboundMediaInput,
  formatLocationText,
  type NormalizedLocation,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  renderTelegramCommandSource,
  renderTelegramTextEntities,
} from "./inbound-text-entities.js";

type TelegramMediaMessage = Pick<
  Message,
  "photo" | "video" | "video_note" | "animation" | "audio" | "voice" | "document" | "sticker"
>;

type TelegramMediaFileRef =
  | NonNullable<Message["photo"]>[number]
  | NonNullable<Message["video"]>
  | NonNullable<Message["video_note"]>
  | NonNullable<Message["animation"]>
  | NonNullable<Message["audio"]>
  | NonNullable<Message["voice"]>
  | NonNullable<Message["document"]>
  | NonNullable<Message["sticker"]>;

export type TelegramMediaKind = Exclude<NonNullable<ChannelInboundMediaInput["kind"]>, "unknown">;

type TelegramPrimaryMedia = {
  kind: TelegramMediaKind;
  fileRef: TelegramMediaFileRef;
};

export function buildSenderName(msg: Message) {
  const name =
    [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ").trim() ||
    msg.from?.username;
  return name || undefined;
}

export function resolveTelegramPrimaryMedia(
  msg: TelegramMediaMessage | undefined | null,
): TelegramPrimaryMedia | undefined {
  if (!msg) {
    return undefined;
  }
  const candidates: Array<[TelegramMediaKind, TelegramMediaFileRef | undefined]> = [
    ["image", msg.photo?.[msg.photo.length - 1]],
    ["video", msg.video ?? msg.video_note ?? msg.animation],
    ["audio", msg.audio ?? msg.voice],
    ["document", msg.document],
    ["sticker", msg.sticker],
  ];
  for (const [kind, fileRef] of candidates) {
    if (fileRef) {
      return { kind, fileRef };
    }
  }
  return undefined;
}

export function isCaptionlessTelegramAudio(msg: Message): boolean {
  const documentMime = msg.document?.mime_type?.split(";")[0]?.trim().toLowerCase();
  return (
    !getTelegramTextParts(msg).text.trim() &&
    Boolean(msg.audio ?? msg.voice ?? documentMime?.startsWith("audio/"))
  );
}

export function buildSenderLabel(msg: Message, senderId?: number | string) {
  const name = buildSenderName(msg);
  const username = msg.from?.username ? `@${msg.from.username}` : undefined;
  const label = name && username ? `${name} (${username})` : name || username;
  const normalizedSenderId =
    senderId != null ? normalizeOptionalString(String(senderId)) : undefined;
  const fallbackId = normalizedSenderId ?? (msg.from?.id != null ? String(msg.from.id) : undefined);
  const idPart = fallbackId ? `id:${fallbackId}` : undefined;
  return [label, idPart].filter(Boolean).join(" ") || "id:unknown";
}

export type TelegramTextEntity = NonNullable<Message["entities"]>[number];

const TELEGRAM_RICH_MESSAGE_PLACEHOLDER = "[unsupported Telegram rich_message received]";

type TelegramInboundRichBlock = RichBlock | (RichBlockCaption & { type: "expandable_blockquote" });

type TelegramTextMessage = Pick<
  Message,
  "text" | "caption" | "entities" | "caption_entities" | "poll" | "contact" | "checklist" | "game"
> & { rich_message?: { blocks: readonly TelegramInboundRichBlock[] } };

function compactRichText(value: ChannelCommandSource): ChannelCommandSource {
  const trimmedLines = replaceChannelCommandSource(value, /^[^\S\n]+|[^\S\n]+$/gm, () => "");
  return trimChannelCommandSource(replaceChannelCommandSource(trimmedLines, /\n+/g, () => "\n"));
}

function joinRichText(parts: Array<ChannelCommandSource | string>): ChannelCommandSource {
  return joinChannelCommandSources(
    parts
      .map((part) =>
        compactRichText(typeof part === "string" ? createChannelCommandSource(part) : part),
      )
      .filter((part) => part.text),
    "\n",
  );
}

function renderRichInlineCommandSource(value: RichText | undefined): ChannelCommandSource {
  if (value === undefined) {
    return createChannelCommandSource("");
  }
  if (typeof value === "string") {
    return createChannelCommandSource(value);
  }
  if (Array.isArray(value)) {
    return joinChannelCommandSources(value.map(renderRichInlineCommandSource));
  }
  switch (value.type) {
    case "anchor":
      return createChannelCommandSource("");
    case "button":
      return renderRichInlineCommandSource(value.button.text);
    case "text_mention": {
      const source = renderRichInlineCommandSource(value.text);
      return createChannelCommandSource(source.text, [{ start: 0, end: source.text.length }]);
    }
    case "custom_emoji":
      return createChannelCommandSource(value.alternative_text);
    case "mathematical_expression":
      return createChannelCommandSource(value.expression);
    default:
      return renderRichInlineCommandSource(value.text);
  }
}

function renderRichInlineText(value: RichText | undefined): string {
  return renderRichInlineCommandSource(value).text;
}

function renderRichCaption(caption: RichBlockCaption | undefined): ChannelCommandSource {
  return caption
    ? joinRichText([
        renderRichInlineCommandSource(caption.text),
        renderRichInlineCommandSource(caption.credit),
      ])
    : createChannelCommandSource("");
}

function renderRichBlock(block: TelegramInboundRichBlock): ChannelCommandSource {
  switch (block.type) {
    case "paragraph":
    case "heading":
    case "pre":
    case "footer":
    case "thinking":
      return renderRichInlineCommandSource(block.text);
    case "expandable_blockquote":
      return "blocks" in block
        ? joinRichText([
            renderRichBlocks(block.blocks),
            renderRichInlineCommandSource(block.credit),
          ])
        : renderRichCaption(block);
    case "pullquote":
      return renderRichCaption(block);
    case "mathematical_expression":
      return createChannelCommandSource(block.expression);
    case "blockquote":
      return joinRichText([
        renderRichInlineCommandSource(block.credit),
        renderRichBlocks(block.blocks),
      ]);
    case "collage":
    case "slideshow":
      return joinRichText([renderRichCaption(block.caption), renderRichBlocks(block.blocks)]);
    case "details":
      return joinRichText([
        renderRichInlineCommandSource(block.summary),
        renderRichBlocks(block.blocks),
      ]);
    case "list":
      return joinRichText(
        block.items.map((item) => joinRichText([item.label, renderRichBlocks(item.blocks)])),
      );
    case "table":
      return joinRichText([
        renderRichInlineCommandSource(block.caption),
        ...block.cells.flatMap((row) =>
          row.map((cell) => renderRichInlineCommandSource(cell.text)),
        ),
      ]);
    case "animation":
    case "audio":
    case "document":
    case "map":
    case "photo":
    case "video":
    case "voice_note":
      return renderRichCaption(block.caption);
    case "buttons":
      return joinRichText(
        block.buttons.map((button) => renderRichInlineCommandSource(button.text)),
      );
    case "anchor":
    case "divider":
      return createChannelCommandSource("");
  }
  block satisfies never;
  return createChannelCommandSource("");
}

function renderRichBlocks(blocks: readonly TelegramInboundRichBlock[]): ChannelCommandSource {
  return joinRichText(blocks.map(renderRichBlock));
}

export function resolveTelegramQuoteText(
  quote: (NonNullable<Message["quote"]> & { rich_texts?: RichText[] }) | undefined,
): string | undefined {
  return quote?.text || quote?.rich_texts?.map(renderRichInlineText).join("\n");
}

export function resolveTelegramRichMessagePlaceholder(
  msg: TelegramTextMessage,
): string | undefined {
  return msg.rich_message ? TELEGRAM_RICH_MESSAGE_PLACEHOLDER : undefined;
}

export function isBinaryContent(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return true;
    }
  }
  return false;
}

export function resolveTelegramTextContent(text: unknown, caption?: unknown): string {
  const raw = typeof text === "string" ? text : typeof caption === "string" ? caption : "";
  return isBinaryContent(raw) ? "" : raw;
}

function formatTelegramPollText(poll: NonNullable<Message["poll"]>): string {
  const correctOptionIds = new Set(poll.correct_option_ids ?? []);
  const optionLines = poll.options.map((option, index) => {
    const optionText = renderTelegramTextEntities(option.text, option.text_entities);
    const voteLabel = option.voter_count === 1 ? "vote" : "votes";
    const correctLabel = correctOptionIds.has(index) ? " (correct)" : "";
    return `${index + 1}. ${optionText} — ${option.voter_count} ${voteLabel}${correctLabel}`;
  });

  return [
    `[Poll] ${renderTelegramTextEntities(poll.question, poll.question_entities)}`,
    ...(poll.description
      ? [renderTelegramTextEntities(poll.description, poll.description_entities)]
      : []),
    ...optionLines,
    `Total voters: ${poll.total_voter_count}`,
    `Type: ${poll.type}`,
    `Visibility: ${poll.is_anonymous ? "anonymous" : "public"}`,
    `Selection: ${poll.allows_multiple_answers ? "multiple answers" : "single answer"}`,
    `Status: ${poll.is_closed ? "closed" : "open"}`,
    ...(poll.explanation
      ? [`Explanation: ${renderTelegramTextEntities(poll.explanation, poll.explanation_entities)}`]
      : []),
  ].join("\n");
}

function telegramCardText(lines: (string | undefined)[]) {
  const text = lines.filter(Boolean).join("\n");
  const commandSource = createChannelCommandSource(text, [{ start: 0, end: text.length }]);
  return { text, entities: [], commandSource };
}

export function isTelegramSharedCard(msg: TelegramTextMessage) {
  return Boolean(msg.contact || msg.checklist || msg.game);
}

export function getTelegramTextParts(msg: TelegramTextMessage): {
  text: string;
  entities: TelegramTextEntity[];
  commandSource?: ChannelCommandSource;
} {
  const text = resolveTelegramTextContent(msg.text, msg.caption);
  if (text) {
    return { text, entities: msg.entities ?? msg.caption_entities ?? [] };
  }
  if (msg.contact) {
    const name = [msg.contact.first_name, msg.contact.last_name]
      .map((value) => normalizeOptionalString(value))
      .filter(Boolean)
      .join(" ");
    const phone = normalizeOptionalString(msg.contact.phone_number);
    return {
      text: `[Shared contact] ${[name, phone].filter(Boolean).join(", ") || "no details"}`,
      entities: [],
    };
  }
  if (msg.checklist) {
    const title = renderTelegramTextEntities(msg.checklist.title, msg.checklist.title_entities);
    const tasks = msg.checklist.tasks.map(
      (task) =>
        `[${task.completion_date ? "x" : " "}] ${renderTelegramTextEntities(task.text, task.text_entities)}`,
    );
    return telegramCardText([`[Checklist] ${title}`, ...tasks]);
  }
  if (msg.game) {
    const { title, description, text: score, text_entities } = msg.game;
    const detail = score && renderTelegramTextEntities(score, text_entities);
    return telegramCardText([`[Game] ${title}`, description, detail]);
  }
  if (msg.poll) {
    return { text: formatTelegramPollText(msg.poll), entities: [] };
  }
  if (!msg.rich_message) {
    return { text: "", entities: [] };
  }
  const commandSource = renderRichBlocks(msg.rich_message.blocks);
  return { text: commandSource.text, entities: [], commandSource };
}

export function projectTelegramCommandText(parts: ReturnType<typeof getTelegramTextParts>): string {
  return projectChannelCommandText(
    renderTelegramCommandSource(parts.text, parts.entities, parts.commandSource?.ranges),
  );
}

export function joinTelegramTextParts(
  messages: readonly Message[],
  separator: string | ((previous: Message) => string),
): { text: string; entities: TelegramTextEntity[]; commandSource?: ChannelCommandSource } {
  const ranges: CommandSourceRange[] = [];
  const textParts: string[] = [];
  const entities: TelegramTextEntity[] = [];
  let offset = 0;
  let previous: Message | undefined;

  for (const message of messages) {
    const textPart = getTelegramTextParts(message);
    if (!textPart.text) {
      continue;
    }
    if (previous) {
      const gap = typeof separator === "string" ? separator : separator(previous);
      textParts.push(gap);
      offset += gap.length;
    }
    entities.push(
      ...textPart.entities.map((entity) => ({ ...entity, offset: entity.offset + offset })),
    );
    for (const range of textPart.commandSource?.ranges ?? []) {
      ranges.push({ start: range.start + offset, end: range.end + offset });
    }
    textParts.push(textPart.text);
    offset += textPart.text.length;
    previous = message;
  }

  const text = textParts.join("");
  return {
    text,
    entities,
    ...(ranges.length ? { commandSource: createChannelCommandSource(text, ranges) } : {}),
  };
}

function isTelegramMentionWordChar(char: string | undefined): boolean {
  return char != null && /[a-z0-9_]/i.test(char);
}

function hasStandaloneTelegramMention(text: string, mention: string): boolean {
  let startIndex = 0;
  while (startIndex < text.length) {
    const idx = text.indexOf(mention, startIndex);
    if (idx === -1) {
      return false;
    }
    const prev = idx > 0 ? text[idx - 1] : undefined;
    const next = text[idx + mention.length];
    if (!isTelegramMentionWordChar(prev) && !isTelegramMentionWordChar(next)) {
      return true;
    }
    startIndex = idx + 1;
  }
  return false;
}

function isBotCommandAddressedToMention(command: string, mention: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(command);
  if (!normalized.startsWith("/") || !normalized.endsWith(mention)) {
    return false;
  }
  const atIndex = normalized.lastIndexOf(mention);
  return atIndex > 1;
}

export function hasBotMention(msg: Message, botUsername: string, botId?: number) {
  if (isTelegramSharedCard(msg)) {
    return false;
  }
  const { text, entities } = getTelegramTextParts(msg);
  const mention = normalizeLowercaseStringOrEmpty(`@${botUsername}`);
  if (hasStandaloneTelegramMention(normalizeLowercaseStringOrEmpty(text), mention)) {
    return true;
  }
  for (const ent of entities) {
    const slice = text.slice(ent.offset, ent.offset + ent.length);
    if (ent.type === "mention" && normalizeLowercaseStringOrEmpty(slice) === mention) {
      return true;
    }
    if (ent.type === "bot_command" && isBotCommandAddressedToMention(slice, mention)) {
      return true;
    }
    if (ent.type === "text_mention" && botId !== undefined && ent.user?.id === botId) {
      return true;
    }
  }
  return false;
}

export function hasLeadingBotCommandAddressedToOtherBot(
  msg: Pick<Message, "text" | "caption" | "entities" | "caption_entities">,
  botUsername: string,
): boolean {
  const { text, entities } = getTelegramTextParts(msg);
  const normalizedBotUsername = normalizeLowercaseStringOrEmpty(botUsername).replace(/^@/u, "");
  if (!normalizedBotUsername) {
    return false;
  }
  const leadingCommand = entities.find(
    (entity) => entity.type === "bot_command" && entity.offset === 0,
  );
  if (!leadingCommand) {
    return false;
  }
  const command = text.slice(0, leadingCommand.length);
  const target = command.match(/^\/[^@\s]+@([a-z0-9_]+)$/iu)?.[1];
  return Boolean(target && target.toLowerCase() !== normalizedBotUsername);
}

export type TelegramForwardedContext = {
  from: string;
  date?: number;
  fromType: string;
  fromId?: string;
  fromUsername?: string;
  fromTitle?: string;
  fromSignature?: string;
  fromChatType?: Chat["type"];
  fromMessageId?: number;
};

export function normalizeForwardedContext(msg: Message): TelegramForwardedContext | null {
  const origin = msg.forward_origin;
  if (!origin) {
    return null;
  }
  const context = { date: origin.date, fromType: origin.type };
  switch (origin.type) {
    case "user": {
      const user = origin.sender_user;
      const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
      const username = normalizeOptionalString(user.username);
      const id = String(user.id);
      const from =
        (name && username
          ? `${name} (@${username})`
          : name || (username ? `@${username}` : undefined)) || `user:${id}`;
      return {
        ...context,
        from,
        fromId: id,
        fromUsername: username,
        fromTitle: name || undefined,
      };
    }
    case "hidden_user": {
      const name = origin.sender_user_name?.trim();
      return name ? { ...context, from: name, fromTitle: name } : null;
    }
    case "chat":
    case "channel": {
      const chat = origin.type === "channel" ? origin.chat : origin.sender_chat;
      const title = normalizeOptionalString(chat.title);
      const username = normalizeOptionalString(chat.username);
      const id = String(chat.id);
      const display = title || (username ? `@${username}` : undefined) || `${origin.type}:${id}`;
      const signature = normalizeOptionalString(origin.author_signature);
      return {
        ...context,
        from: signature ? `${display} (${signature})` : display,
        fromId: id,
        fromUsername: username,
        fromTitle: title,
        fromSignature: signature,
        fromChatType: normalizeOptionalString(chat.type) as Chat["type"] | undefined,
        fromMessageId: origin.type === "channel" ? origin.message_id : undefined,
      };
    }
    default:
      origin satisfies never;
      return null;
  }
}

export type TelegramNonTextBody =
  | { kind: "location"; text: string; location: NormalizedLocation }
  | { kind: "dice"; text: string };

export function resolveTelegramNonTextBody(msg: Message): TelegramNonTextBody | undefined {
  const location = extractTelegramLocation(msg);
  if (location) {
    return { kind: "location", text: formatLocationText(location), location };
  }
  const dice = msg.dice;
  const emoji = normalizeOptionalString(dice?.emoji);
  return dice && emoji && Number.isFinite(dice.value)
    ? { kind: "dice", text: `[Dice ${emoji} = ${dice.value}]` }
    : undefined;
}

export function extractTelegramLocation(msg: Message): NormalizedLocation | null {
  const { venue } = msg;
  const location = venue?.location ?? msg.location;
  if (!location) {
    return null;
  }
  const isLive = !venue && typeof location.live_period === "number" && location.live_period > 0;
  return {
    latitude: location.latitude,
    longitude: location.longitude,
    accuracy: location.horizontal_accuracy,
    ...(venue ? { name: venue.title, address: venue.address } : {}),
    source: venue ? "place" : isLive ? "live" : "pin",
    isLive,
  };
}

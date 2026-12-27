import { isRecord } from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import type { PersistentDedupeEntry } from "openclaw/plugin-sdk/persistent-dedupe";
import { z } from "zod";
import { buildNextcloudTalkReactionEventId } from "./reaction-event-id.js";
import type {
  NextcloudTalkInboundAttachment,
  NextcloudTalkInboundMessage,
  NextcloudTalkInboundQuote,
  NextcloudTalkInboundReaction,
} from "./types.js";

export const NEXTCLOUD_TALK_INGRESS_PAYLOAD_VERSION = 1;
const NEXTCLOUD_TALK_REACTION_MAX_LENGTH = 32;

export type NextcloudTalkIngressPayload = {
  version: 1;
  receivedAt: number;
  rawEvent: string;
};

export type NextcloudTalkLegacyReplayEntry = PersistentDedupeEntry;

export type NextcloudTalkLegacyReplayStore = {
  entries: () => Promise<Array<{ value: NextcloudTalkLegacyReplayEntry }>>;
  clear: () => Promise<void>;
};

export class NextcloudTalkWebhookPayloadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NextcloudTalkWebhookPayloadError";
  }
}

function parseRawObject(rawEvent: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawEvent);
  } catch (error) {
    throw new NextcloudTalkWebhookPayloadError("Nextcloud Talk webhook contains invalid JSON.", {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new NextcloudTalkWebhookPayloadError("Nextcloud Talk webhook must be a JSON object.");
  }
  return parsed;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  throw new NextcloudTalkWebhookPayloadError(`Nextcloud Talk webhook is missing ${field}.`);
}

function parseNextcloudTalkQuotedReply(
  envelope: Record<string, unknown>,
): NextcloudTalkInboundQuote | undefined {
  const object = isRecord(envelope.object) ? envelope.object : null;
  const quote = isRecord(object?.inReplyTo) ? object.inReplyTo : null;
  const actor = isRecord(quote?.actor) ? quote.actor : null;
  const parent = isRecord(quote?.object) ? quote.object : null;
  if (
    quote?.type !== "Note" ||
    actor?.type !== "Person" ||
    typeof actor.id !== "string" ||
    !actor.id.trim() ||
    typeof actor.name !== "string" ||
    parent?.type !== "Note" ||
    typeof parent.id !== "string" ||
    !parent.id.trim() ||
    typeof parent.content !== "string"
  ) {
    return undefined;
  }

  const body = renderNextcloudTalkNoteContent(parent.content);
  if (body === undefined) {
    return undefined;
  }
  return {
    id: parent.id.trim(),
    senderId: actor.id.trim(),
    senderName: actor.name,
    body,
  };
}

function renderNextcloudTalkNoteContent(content: string): string | undefined {
  let structured: unknown;
  try {
    structured = JSON.parse(content);
  } catch {}
  if (Array.isArray(structured)) {
    return undefined;
  }
  if (!isRecord(structured)) {
    return content;
  }
  const parameters: Record<string, unknown> | undefined = isRecord(structured.parameters)
    ? structured.parameters
    : Array.isArray(structured.parameters) && structured.parameters.length === 0
      ? {}
      : undefined;
  if (typeof structured.message !== "string" || !parameters) {
    return undefined;
  }
  return structured.message.replace(/\{([^{}]+)\}/gu, (placeholder, key: string) => {
    const parameter = Object.hasOwn(parameters, key) ? parameters[key] : undefined;
    return isRecord(parameter) && typeof parameter.name === "string" ? parameter.name : placeholder;
  });
}

type ParsedNextcloudTalkReaction = {
  eventId: string;
  roomToken: string;
  roomName: string;
  senderId: string;
  senderName: string;
  reaction: NextcloudTalkInboundReaction;
};

function parseNextcloudTalkReaction(
  envelope: Record<string, unknown>,
): ParsedNextcloudTalkReaction | null {
  if (envelope.type !== "Like") {
    return null;
  }
  const actor = isRecord(envelope.actor) ? envelope.actor : null;
  const object = isRecord(envelope.object) ? envelope.object : null;
  const target = isRecord(envelope.target) ? envelope.target : null;
  const actorId = typeof actor?.id === "string" ? actor.id.trim() : "";
  const messageId = typeof object?.id === "string" ? object.id.trim() : "";
  const roomToken = typeof target?.id === "string" ? target.id.trim() : "";
  const emoji = typeof envelope.content === "string" ? envelope.content.trim() : "";
  const published = typeof envelope.published === "string" ? envelope.published.trim() : "";
  if (
    actor?.type !== "Person" ||
    !actorId ||
    actorId.startsWith("bots/") ||
    object?.type !== "Note" ||
    !/^[1-9]\d*$/u.test(messageId) ||
    target?.type !== "Collection" ||
    !roomToken ||
    !emoji ||
    emoji.length > NEXTCLOUD_TALK_REACTION_MAX_LENGTH ||
    !published
  ) {
    return null;
  }
  const body =
    typeof object.content === "string" ? renderNextcloudTalkNoteContent(object.content) : undefined;
  return {
    eventId: buildNextcloudTalkReactionEventId({
      messageId,
      roomToken,
      actorId,
      emoji,
      published,
    }),
    roomToken,
    roomName: typeof target.name === "string" ? target.name : "",
    senderId: actorId,
    senderName: typeof actor.name === "string" ? actor.name : "",
    reaction: { emoji, messageId, ...(body ? { body } : {}) },
  };
}

export type ParsedNextcloudTalkFileShare = {
  text: string;
  mentionText: string;
  attachment?: NextcloudTalkInboundAttachment;
  attachmentIssue?: "media_missing_metadata";
};

function parseDeclaredSizeBytes(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseFileAttachment(value: unknown): NextcloudTalkInboundAttachment | undefined {
  if (!isRecord(value) || value.type !== "file") {
    return undefined;
  }
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const mimeType = typeof value.mimetype === "string" ? value.mimetype.trim() : "";
  const shareUrl = typeof value.link === "string" ? value.link.trim() : "";
  const declaredSizeBytes = parseDeclaredSizeBytes(value.size);
  const hideDownload = value["hide-download"];
  if (
    !name ||
    !mimeType ||
    !shareUrl ||
    declaredSizeBytes === undefined ||
    (hideDownload !== undefined && hideDownload !== "yes" && hideDownload !== "no")
  ) {
    return undefined;
  }
  const fileId = typeof value.id === "string" && value.id.trim() ? value.id.trim() : undefined;
  return {
    ...(fileId ? { fileId } : {}),
    name,
    mimeType,
    declaredSizeBytes,
    shareUrl,
    hideDownload: hideDownload === "yes",
  };
}

function parseNextcloudTalkFileSharedActivity(
  envelope: Record<string, unknown>,
): ParsedNextcloudTalkFileShare | null {
  if (envelope.type !== "Activity") {
    return null;
  }
  const object = isRecord(envelope.object) ? envelope.object : null;
  if (
    object?.type !== "Note" ||
    (object.name !== "file_shared" && object.name !== "message" && object.name !== "")
  ) {
    return null;
  }

  let content: unknown;
  try {
    content = typeof object.content === "string" ? JSON.parse(object.content) : null;
  } catch {
    content = null;
  }
  const contentRecord = isRecord(content) ? content : null;
  const parameters = isRecord(contentRecord?.parameters) ? contentRecord.parameters : null;
  if (!parameters || !Object.hasOwn(parameters, "file")) {
    return null;
  }
  const message = typeof contentRecord?.message === "string" ? contentRecord.message : "";
  const text = message.trim() === "{file}" ? "" : message;
  const mentionText = text.replace(/\{([^{}]+)\}/gu, (placeholder, key: string) => {
    const parameter = Object.hasOwn(parameters, key) ? parameters[key] : undefined;
    return isRecord(parameter) && parameter.type === "user" && typeof parameter.name === "string"
      ? `@${parameter.name}`
      : placeholder;
  });
  const attachment = parseFileAttachment(parameters.file);
  return attachment
    ? { text, mentionText, attachment }
    : { text, mentionText, attachmentIssue: "media_missing_metadata" };
}

export function inspectNextcloudTalkWebhookEnvelope(
  rawEvent: string,
  options?: { reactions?: boolean },
): { eventId: string; laneKey: string } | null {
  const envelope = parseRawObject(rawEvent);
  if (envelope.type === "Like") {
    const reaction = options?.reactions ? parseNextcloudTalkReaction(envelope) : null;
    return reaction ? { eventId: reaction.eventId, laneKey: `room:${reaction.roomToken}` } : null;
  }
  const isCreateMessage = envelope.type === "Create";
  const isFileShare = parseNextcloudTalkFileSharedActivity(envelope) !== null;
  if (!isCreateMessage && !isFileShare) {
    return null;
  }
  const object = isRecord(envelope.object) ? envelope.object : null;
  if (object?.type !== undefined && object.type !== "Note") {
    return null;
  }
  if (!object) {
    throw new NextcloudTalkWebhookPayloadError("Nextcloud Talk webhook is missing object.");
  }
  const target = isRecord(envelope.target) ? envelope.target : null;
  return {
    eventId: requiredString(object.id, "object.id"),
    laneKey: `room:${requiredString(target?.id, "target.id")}`,
  };
}

const NextcloudTalkWebhookPayloadSchema = z.object({
  type: z.enum(["Create", "Update", "Delete", "Activity"]),
  actor: z.object({
    type: z.literal("Person"),
    id: z.string().min(1),
    name: z.string(),
  }),
  object: z.object({
    type: z.literal("Note"),
    id: z.string().min(1),
    name: z.string(),
    content: z.string(),
    mediaType: z.string(),
  }),
  target: z.object({
    type: z.literal("Collection"),
    id: z.string().min(1),
    name: z.string(),
  }),
});

export function parseClaimedMessage(
  payload: NextcloudTalkIngressPayload,
  claimedId: string,
): NextcloudTalkInboundMessage {
  const rawEnvelope = parseRawObject(payload.rawEvent);
  const reaction = parseNextcloudTalkReaction(rawEnvelope);
  if (reaction) {
    if (reaction.eventId !== claimedId) {
      throw new NextcloudTalkWebhookPayloadError(
        `Nextcloud Talk ingress row ${claimedId} has invalid message identity.`,
      );
    }
    return {
      messageId: reaction.eventId,
      roomToken: reaction.roomToken,
      roomName: reaction.roomName,
      senderId: reaction.senderId,
      senderName: reaction.senderName,
      text: `[reacted with ${reaction.reaction.emoji} to message ${reaction.reaction.messageId}]`,
      mediaType: "text/plain",
      timestamp: payload.receivedAt,
      isGroupChat: true,
      reaction: reaction.reaction,
    };
  }
  const result = NextcloudTalkWebhookPayloadSchema.safeParse(rawEnvelope);
  const fileShare = parseNextcloudTalkFileSharedActivity(rawEnvelope);
  if (!result.success) {
    throw new NextcloudTalkWebhookPayloadError(
      `Nextcloud Talk ingress row ${claimedId} has invalid message identity.`,
    );
  }
  const webhook = result.data;
  const isSupportedEvent =
    webhook.type === "Create" || (webhook.type === "Activity" && fileShare !== null);
  if (!isSupportedEvent || webhook.object.id !== claimedId) {
    throw new NextcloudTalkWebhookPayloadError(
      `Nextcloud Talk ingress row ${claimedId} has invalid message identity.`,
    );
  }
  const roomId = requiredString(webhook.target.id, "target.id");
  const quote = parseNextcloudTalkQuotedReply(rawEnvelope);
  const message: NextcloudTalkInboundMessage = {
    messageId: webhook.object.id,
    roomToken: roomId,
    roomName: webhook.target.name,
    senderId: webhook.actor.id,
    senderName: webhook.actor.name,
    text: fileShare ? fileShare.text : webhook.object.content || webhook.object.name,
    ...(fileShare ? { mentionText: fileShare.mentionText } : {}),
    mediaType: webhook.object.mediaType || "text/plain",
    timestamp: payload.receivedAt,
    isGroupChat: true,
    ...(fileShare?.attachment ? { attachment: fileShare.attachment } : {}),
    ...(fileShare?.attachmentIssue ? { attachmentIssue: fileShare.attachmentIssue } : {}),
    ...(quote ? { quote } : {}),
  };
  return message;
}

export function describeIgnoredWebhookEvent(rawEvent: string): string {
  const envelope = parseRawObject(rawEvent);
  const type = typeof envelope.type === "string" ? envelope.type : "unknown";
  const object = isRecord(envelope.object) ? envelope.object : null;
  const objectType = typeof object?.type === "string" ? object.type : "unknown";
  return `type=${type} objectType=${objectType}`;
}

import { isRecord } from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import type { PersistentDedupeEntry } from "openclaw/plugin-sdk/persistent-dedupe";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { z } from "zod";
import type {
  NextcloudTalkInboundAttachment,
  NextcloudTalkInboundMessage,
  NextcloudTalkInboundQuote,
} from "./types.js";

export const NEXTCLOUD_TALK_INGRESS_PAYLOAD_VERSION = 1;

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

  let body = parent.content;
  let structured: unknown;
  try {
    structured = JSON.parse(body);
  } catch {}
  if (isRecord(structured)) {
    const parameters: Record<string, unknown> | undefined = isRecord(structured.parameters)
      ? structured.parameters
      : Array.isArray(structured.parameters) && structured.parameters.length === 0
        ? {}
        : undefined;
    if (typeof structured.message !== "string" || !parameters) {
      return undefined;
    }
    body = structured.message.replace(/\{([^{}]+)\}/gu, (placeholder, key: string) => {
      const parameter = Object.hasOwn(parameters, key) ? parameters[key] : undefined;
      return isRecord(parameter) && typeof parameter.name === "string"
        ? parameter.name
        : placeholder;
    });
  } else if (Array.isArray(structured)) {
    return undefined;
  }
  return {
    id: parent.id.trim(),
    senderId: actor.id.trim(),
    senderName: actor.name,
    body,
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
  // Only referenced user placeholders contribute to mention gating. Actor and
  // file metadata may contain the bot name without addressing the bot.
  const mentionText = substituteUserMentionPlaceholders(text, parameters);
  const attachment = parseFileAttachment(parameters.file);
  return attachment
    ? { text, mentionText, attachment }
    : { text, mentionText, attachmentIssue: "media_missing_metadata" };
}

export function inspectNextcloudTalkWebhookEnvelope(
  rawEvent: string,
): { eventId: string; laneKey: string } | null {
  const envelope = parseRawObject(rawEvent);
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

/**
 * Resolve Talk rich-mention placeholders in a plain chat message.
 *
 * Talk delivers native @-mentions as `{mention-userN}` placeholders whose display
 * names live in the rich-object `parameters` map. File-share activities already get
 * this treatment; plain `Create` messages did not, so a message that was ONLY a
 * native user tag arrived as `{mention-user1}` with no literal `@Name` anywhere in
 * the text - invisible to text-pattern mention gating. This mirrors the file-share
 * resolution: parse `object.content` as the rich JSON envelope and replace every
 * `{key}` placeholder with `@<display-name>` when the parameter is a user.
 * Returns undefined when the content is not such a rich JSON object.
 */
/**
 * ONE shared substitution rule for BOTH message paths (plain chat `Create` and
 * file-share captions/`Activity`): a placeholder is replaced with `@Name` if and
 * only if its key exists and its parameter is a user-typed entry with a string
 * name. Everything else (actor tags, file metadata, unknown placeholders) stays
 * as the literal placeholder so it cannot contribute a mention. Keeping the
 * substitution in a single function guarantees the two paths can never drift
 * on how rich-user tags are handled (ClawSweeper review finding, P2).
 */
function substituteUserMentionPlaceholders(
  text: string,
  parameters: Record<string, unknown> | Array<unknown> | null,
): string {
  // Talk sends the rich-object parameters map in two shapes: `{key: {...}}`
  // when the client used mentions, and an EMPTY `[]` array when the message was
  // plain text. An array has no named keys, so it simply yields no mentions —
  // but it must still count as a valid rich envelope, otherwise the decoded
  // message text stays wrapped in JSON and text patterns can never match.
  const lookupParameters = Array.isArray(parameters) ? null : parameters;
  return text.replace(/\{([^{}]+)\}/gu, (placeholder, key: string) => {
    const parameter =
      lookupParameters && Object.hasOwn(lookupParameters, key) ? lookupParameters[key] : undefined;
    return isRecord(parameter) && parameter.type === "user" && typeof parameter.name === "string"
      ? `@${parameter.name}`
      : placeholder;
  });
}

export function decodeNextcloudTalkChatEnvelope(
  content: string,
): { message: string; parameters: Record<string, unknown> } | undefined {
  const parsed = content.trimStart().startsWith("{") ? safeParseJson<unknown>(content) : undefined;
  if (
    !isRecord(parsed) ||
    !Object.hasOwn(parsed, "parameters") ||
    typeof parsed.message !== "string"
  ) {
    return undefined;
  }
  // Talk sends `[]` when a message has no parameters.
  return {
    message: parsed.message,
    parameters: isRecord(parsed.parameters) ? parsed.parameters : {},
  };
}

export function resolveMentionTextFromContent(content: string): string | undefined {
  const envelope = decodeNextcloudTalkChatEnvelope(content);
  return envelope && substituteUserMentionPlaceholders(envelope.message, envelope.parameters);
}

export function parseClaimedMessage(payload: NextcloudTalkIngressPayload, claimedId: string) {
  const rawEnvelope = parseRawObject(payload.rawEvent);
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
    // Prefer the file-share resolution; for plain chat messages fall back to
    // resolving native mention placeholders out of the content.
    ...(() => {
      const mentionText = fileShare
        ? fileShare.mentionText
        : resolveMentionTextFromContent(webhook.object.content);
      return mentionText ? { mentionText } : {};
    })(),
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

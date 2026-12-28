import {
  isRecord,
  normalizeNullableString as nonEmptyString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const LINE_WEBHOOK_SPOOL_VERSION = 1;

export const LINE_WEBHOOK_SPOOL_INVALID_PAYLOAD_MESSAGE = "LINE webhook spool payload is invalid.";

export const LINE_WEBHOOK_SPOOL_INVALID_EVENT_REASON = "invalid-event";

export type LineWebhookSpoolPayload = {
  version: number;
  rawEvent: string;
  destination: string;
};

export class LineWebhookPayloadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LineWebhookPayloadError";
  }
}

export function eventIdFor(event: unknown): string {
  if (!isRecord(event)) {
    throw new LineWebhookPayloadError("LINE webhook event must be an object.");
  }
  if (event.type === "message") {
    const message = isRecord(event.message) ? event.message : undefined;
    const messageId = nonEmptyString(message?.id);
    if (messageId) {
      return `message:${messageId}`;
    }
  }
  const webhookEventId = nonEmptyString(event.webhookEventId);
  if (webhookEventId) {
    return `event:${webhookEventId}`;
  }
  throw new LineWebhookPayloadError("LINE webhook event is missing a stable delivery id.");
}

export function legacyEventIdFor(event: unknown): string | null {
  if (!isRecord(event)) {
    return null;
  }
  return nonEmptyString(event.webhookEventId);
}

export function laneKeyFor(event: unknown, eventId: string): string {
  if (!isRecord(event)) {
    return eventId;
  }
  const source = isRecord(event.source) ? event.source : undefined;
  if (source?.type === "group") {
    const groupId = nonEmptyString(source.groupId);
    if (groupId) {
      return `group:${groupId}`;
    }
  }
  if (source?.type === "room") {
    const roomId = nonEmptyString(source.roomId);
    if (roomId) {
      return `room:${roomId}`;
    }
  }
  if (source?.type === "user") {
    const userId = nonEmptyString(source.userId);
    if (userId) {
      return `user:${userId}`;
    }
  }
  return eventId;
}

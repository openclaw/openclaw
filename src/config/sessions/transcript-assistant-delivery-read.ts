import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AssistantDeliveryTtsFacts, AssistantMessage } from "../../llm/types.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import {
  extractAssistantPhaseText,
  prepareAssistantTranscriptText,
} from "../../shared/chat-message-content.js";
import type { LatestTranscriptAssistantText } from "./session-accessor.types.js";

type AssistantDeliveryFacts = NonNullable<AssistantMessage["openclawDelivery"]>;

function readAssistantDeliveryFacts(value: unknown): AssistantDeliveryFacts | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const facts: AssistantDeliveryFacts = {};
  if (value.audioAsVoice === true) {
    facts.audioAsVoice = true;
  }
  if (typeof value.replyToId === "string" && value.replyToId.trim()) {
    facts.replyToId = value.replyToId;
  } else if (value.replyToCurrent === true) {
    facts.replyToCurrent = true;
  }
  if (typeof value.sourceMessageId === "string" && /^[1-9]\d{0,19}$/.test(value.sourceMessageId)) {
    facts.sourceMessageId = value.sourceMessageId;
  }
  if (Array.isArray(value.mediaUrls)) {
    const mediaUrls = value.mediaUrls.filter(
      (url): url is string => typeof url === "string" && url.trim().length > 0,
    );
    if (mediaUrls.length) {
      facts.mediaUrls = mediaUrls;
    }
  }
  if (isRecord(value.tts) && value.tts.tagged === true) {
    const tts: AssistantDeliveryTtsFacts = { tagged: true };
    if (typeof value.tts.text === "string") {
      tts.text = value.tts.text;
    }
    if (Array.isArray(value.tts.directives)) {
      tts.directives = value.tts.directives.flatMap((directive) => {
        if (!isRecord(directive) || !isRecord(directive.values)) {
          return [];
        }
        const entries = Object.entries(directive.values);
        if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) {
          return [];
        }
        const values = Object.fromEntries(entries);
        return [
          {
            ...(typeof directive.provider === "string" ? { provider: directive.provider } : {}),
            values,
          },
        ];
      });
    }
    facts.tts = tts;
  }
  return Object.keys(facts).length ? facts : undefined;
}

export function projectAssistantTranscriptMirrorIdentity(message: unknown) {
  if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
    return undefined;
  }
  const text = message.content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.trim()
        ? [part.text.trim()]
        : [],
    )
    .join("\n");
  return text
    ? { text, mediaUrls: readAssistantDeliveryFacts(message.openclawDelivery)?.mediaUrls ?? [] }
    : undefined;
}

export function projectAssistantTranscriptText(
  message: unknown,
  id?: unknown,
): LatestTranscriptAssistantText | undefined {
  if (!isRecord(message) || message.role !== "assistant") {
    return undefined;
  }
  const text = prepareAssistantTranscriptText(message, extractAssistantPhaseText(message));
  if (!text?.trim()) {
    return undefined;
  }
  const openclawDelivery = readAssistantDeliveryFacts(message.openclawDelivery);
  return {
    ...(typeof id === "string" && id ? { id } : {}),
    text,
    ...(typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
      ? { timestamp: message.timestamp }
      : {}),
    ...(openclawDelivery ? { openclawDelivery } : {}),
  };
}

export function findSavedAssistantTranscriptReply(
  messages: readonly unknown[],
  runId: string,
): { id: string; text: string } | undefined {
  for (const message of messages.toReversed()) {
    if (readSessionTranscriptRunId(message) !== runId) {
      continue;
    }
    const reply = projectAssistantTranscriptText(message, readSessionMessageIdentity(message)?.id);
    if (reply?.id) {
      return { id: reply.id, text: reply.text };
    }
  }
  return undefined;
}

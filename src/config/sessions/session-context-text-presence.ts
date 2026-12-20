import type { SessionTreeEntry } from "@openclaw/agent-core";
import { createCustomMessage } from "../../../packages/agent-core/src/harness/messages.js";
import {
  escapeInternalRuntimeContextDelimiters,
  readRuntimeContextFragments,
} from "../../agents/internal-runtime-context.js";
import { normalizeInboundTextNewlines } from "../../auto-reply/reply/inbound-text.js";
import { readModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import {
  extractAssistantTextForPhase,
  prepareAssistantTranscriptText,
} from "../../shared/chat-message-content.js";
import type { ContextEntry } from "./session-model-context-window.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";

type SessionContextTextCursor = {
  entryId: string;
  readBytes: number;
  readEvents: number;
  version: SessionTranscriptContextVersion;
};

export type SessionContextTextPresence = {
  assistantText: string;
  contextText: string;
  maxBytes: number;
  maxEvents: number;
  cursor?: SessionContextTextCursor;
};

export type SessionContextTextPresenceResult = {
  contextTextPresent: boolean;
  contextTextCandidates?: {
    texts: string[];
    cursor: Omit<SessionContextTextCursor, "version">;
  };
  version?: SessionTranscriptContextVersion;
};

export function readSessionContextTextPresence(
  entries: { length: number; at: (index: number) => ContextEntry | undefined },
  read: (
    entry: ContextEntry,
    maxBytes: number,
  ) => { event: SessionTreeEntry; bytes: number } | undefined,
  options: SessionContextTextPresence,
): SessionContextTextPresenceResult {
  if (
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes <= 0 ||
    !Number.isSafeInteger(options.maxEvents) ||
    options.maxEvents <= 0
  ) {
    throw new RangeError("Context text presence limits must be positive safe integers");
  }
  const absent = { contextTextPresent: false };
  const assistantText = normalizeInboundTextNewlines(options.assistantText).trim();
  const contextText = normalizeInboundTextNewlines(options.contextText).trim();
  if (!assistantText || !contextText) {
    return absent;
  }
  const encodedContextText = JSON.stringify(
    escapeInternalRuntimeContextDelimiters(contextText),
  ).slice(1, -1);
  let readBytes = options.cursor?.readBytes ?? 0;
  let readEvents = options.cursor?.readEvents ?? 0;
  if (
    !Number.isSafeInteger(readBytes) ||
    readBytes < 0 ||
    readBytes >= options.maxBytes ||
    !Number.isSafeInteger(readEvents) ||
    readEvents < 0 ||
    readEvents >= options.maxEvents
  ) {
    return absent;
  }
  if (options.cursor && entries.at(readEvents - 1)?.id !== options.cursor.entryId) {
    return absent;
  }
  for (let index = readEvents; index < entries.length && readEvents < options.maxEvents; index++) {
    const entry = entries.at(index);
    if (!entry) {
      return absent;
    }
    readEvents++;

    if (
      entry.type !== "custom_message" &&
      (entry.type !== "message" || !["assistant", "user", "custom"].includes(entry.message.role))
    ) {
      continue;
    }
    const loaded = read(entry, options.maxBytes - readBytes);
    if (!loaded || loaded.bytes > options.maxBytes - readBytes) {
      return absent;
    }
    readBytes += loaded.bytes;
    const event = loaded.event;
    const message =
      event.type === "message"
        ? event.message
        : event.type === "custom_message"
          ? createCustomMessage(
              event.customType,
              event.content,
              event.display,
              event.details,
              event.timestamp,
            )
          : undefined;
    if (!message) {
      continue;
    }
    const assistantTexts =
      message.role === "assistant"
        ? ([undefined, "commentary", "final_answer"] as const).flatMap((phase) => {
            const text = extractAssistantTextForPhase(message, { phase });
            if (!text) {
              return [];
            }
            const prepared = prepareAssistantTranscriptText(
              { ...message, phase, text: undefined, content: [{ type: "text", text }] },
              text,
            );
            return prepared?.trim() ? [prepared] : [];
          })
        : [];
    if (
      assistantTexts.some((text) => normalizeInboundTextNewlines(text).trim() === assistantText)
    ) {
      return { contextTextPresent: true };
    }
    const projection = readModelPromptProjection(message);
    if (projection) {
      const text = normalizeInboundTextNewlines(projection);
      if (text.includes(contextText) || text.includes(encodedContextText)) {
        return { contextTextPresent: true };
      }
    }
    if (
      readRuntimeContextFragments(message).some(
        (fragment) =>
          fragment.kind === "conversation-data" &&
          normalizeInboundTextNewlines(fragment.text).includes(contextText),
      )
    ) {
      return { contextTextPresent: true };
    }
    if (assistantTexts.length > 0) {
      return {
        contextTextPresent: false,
        contextTextCandidates: {
          texts: assistantTexts,
          cursor: { entryId: entry.id, readBytes, readEvents },
        },
      };
    }
  }
  return absent;
}

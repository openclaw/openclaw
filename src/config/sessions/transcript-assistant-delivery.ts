import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stripMixedSilentReplyTokens } from "../../auto-reply/reply/mixed-silent-reply-tokens.js";
import type { AssistantDeliveryTtsFacts, AssistantHistoryMessage } from "../../llm/types.js";
import { readAssistantTextBlocksForPhase } from "../../shared/chat-message-content.js";
import { createTextPartCodeRegionResolver } from "../../shared/text/code-regions.js";
import { trimTextPreservingCode } from "../../shared/text/text-projection.js";
import { extractTtsDirectiveParts } from "../../tts/directive-facts.js";
import {
  parseInlineDirectiveParts,
  stripInlineDirectivePartsForDelivery,
} from "../../utils/directive-tags.js";
export { projectAssistantTranscriptText } from "./transcript-assistant-delivery-read.js";

type AssistantDirectiveMessage = {
  content?: unknown;
  display?: boolean;
  openclawDelivery?: unknown;
  role?: unknown;
};

type AssistantDeliveryFacts = NonNullable<AssistantHistoryMessage["openclawDelivery"]>;

export type PrepareAssistantTranscriptMessage = <T extends AssistantHistoryMessage>(
  message: T,
  sourceText: string | undefined,
) => T;

export function recordAssistantManagedMediaUrls<T extends AssistantDirectiveMessage>(
  message: T,
  urls: readonly string[] | undefined,
): T {
  const mediaUrls = Array.from(new Set(urls?.map((url) => url.trim()).filter(Boolean) ?? []));
  if (message.role === "assistant" && mediaUrls.length > 0) {
    Object.assign(message, {
      openclawDelivery: {
        ...(isRecord(message.openclawDelivery) ? message.openclawDelivery : {}),
        mediaUrls,
      },
    });
  }
  return message;
}

function mergeTtsFacts(
  current: AssistantDeliveryTtsFacts | undefined,
  next: AssistantDeliveryTtsFacts,
): AssistantDeliveryTtsFacts {
  const text = current?.text ?? next.text;
  const fallbackText = [current, next]
    .map((facts) => facts?.fallbackText ?? facts?.text)
    .filter(Boolean)
    .join("\n");
  return {
    tagged: true,
    ...(text != null ? { text } : {}),
    ...(fallbackText && fallbackText !== text ? { fallbackText } : {}),
    ...(current?.directives || next.directives
      ? { directives: [...(current?.directives ?? []), ...(next.directives ?? [])] }
      : {}),
  };
}

export function applyAssistantDeliveryDirectives<T extends AssistantDirectiveMessage>(
  message: T,
  options?: { managedMediaUrls?: readonly string[] },
): T {
  if (message.role !== "assistant" || !Array.isArray(message.content)) {
    return message;
  }
  const finalBlocks = readAssistantTextBlocksForPhase(message, "final_answer");
  const blocks = finalBlocks.length ? finalBlocks : readAssistantTextBlocksForPhase(message);
  const original = blocks.map((block) => block.text);
  const parsed = parseInlineDirectiveParts(original);
  const stripped = stripInlineDirectivePartsForDelivery(parsed.map((part) => part.text));
  const tts = extractTtsDirectiveParts(stripped.map((part) => part.text));
  const codeRegions =
    blocks.length > 1
      ? createTextPartCodeRegionResolver(tts.map((part) => part.cleanedText))
      : undefined;
  let facts: AssistantDeliveryFacts | undefined;
  let textChanged = false;
  for (const [index, block] of blocks.entries()) {
    const reply = expectDefined(parsed[index], "parsed assistant part");
    const speech = expectDefined(tts[index], "prepared assistant speech part");
    const hasDeliveryFacts = reply.hasAudioTag || reply.hasReplyTag || Boolean(speech.facts);
    if (speech.cleanedText === original[index] && !hasDeliveryFacts) {
      continue;
    }
    block.text = speech.facts
      ? trimTextPreservingCode(speech.cleanedText, "both", codeRegions?.(index))
      : speech.cleanedText;
    textChanged ||= block.text !== original[index];
    if (!hasDeliveryFacts) {
      continue;
    }
    facts ??= {};
    Object.assign(facts, {
      ...(reply.audioAsVoice ? { audioAsVoice: true as const } : {}),
      ...(reply.replyToCurrent ? { replyToCurrent: true as const } : {}),
      ...(reply.replyToExplicitId ? { replyToId: reply.replyToExplicitId } : {}),
      ...(speech.facts ? { tts: mergeTtsFacts(facts.tts, speech.facts) } : {}),
    });
  }
  if (
    textChanged &&
    message.display === undefined &&
    stripMixedSilentReplyTokens(original.join("")) === null
  ) {
    Object.assign(message, { display: true });
  }
  if (facts) {
    const currentFacts = isRecord(message.openclawDelivery) ? message.openclawDelivery : undefined;
    const mergedFacts = { ...currentFacts, ...facts };
    if (facts.replyToId) {
      delete mergedFacts.replyToCurrent;
    } else if (facts.replyToCurrent) {
      delete mergedFacts.replyToId;
    }
    Object.assign(message, { openclawDelivery: mergedFacts });
  }
  return recordAssistantManagedMediaUrls(message, options?.managedMediaUrls);
}

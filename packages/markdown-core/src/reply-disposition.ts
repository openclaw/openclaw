import {
  plainToolCallTransform,
  stripAssistantInternalTraceLines,
  stripInvisibleAssistantText,
  stripLegacyBracketToolCallBlocks,
  stripMinimaxToolCallXml,
  stripRelevantMemoriesTags,
} from "./assistant-text-transforms.js";
import { orderDeliveryStages } from "./delivery-stages.js";
import { stripDowngradedToolCallText } from "./downgraded-tool-call-text.js";
import { visibleFinalText } from "./final-tags.js";
import { stripDeliveryDirectives } from "./inline-reply-tags.js";
import { stripModelSpecialTokens } from "./model-special-token-transform.js";
import { stripReasoningTagsFromMarkdown } from "./reasoning-tags-batch.js";
import { isInternalFormattingArtifact, isSilentReplyText } from "./reply-tokens.js";
import { stripToolCallXmlTags } from "./tool-call-xml-transform.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

const stripTools = (text: string, preserveUnclosed = false) =>
  stripToolCallXmlTags(text, {
    stripFunctionCallsXmlPayloads: true,
    stripFunctionResponseAfterPluralToolCalls: true,
    preserveUnclosed,
  });

export function stripClosedToolPayloads(source: string): string {
  const text = source.includes("</") ? stripTools(source, true) : source;
  return text.includes("[/") ? stripLegacyBracketToolCallBlocks(text) : text;
}

const delivery = orderDeliveryStages<(text: string) => string>({
  minimax: stripMinimaxToolCallXml,
  modelTokens: stripModelSpecialTokens,
  memories: stripRelevantMemoriesTags,
  xml: stripTools,
  legacy: stripLegacyBracketToolCallBlocks,
  plain: plainToolCallTransform,
  downgraded: stripDowngradedToolCallText,
});

function filterDeliveryText(source: string): string {
  let text = source;
  for (const transform of delivery) {
    text = transform(text);
    if (!text) {
      break;
    }
  }
  return text;
}

export function resolveReplyDisposition(
  source: string,
  enforceFinalTag: boolean,
): { disposition: "empty" | "silent" } | { disposition: "visible"; text: string } {
  const answer = source.includes("<")
    ? stripReasoningTagsFromMarkdown(stripClosedToolPayloads(source), {
        mode: "strict",
        scope: "all",
      })
    : source;
  const text = filterDeliveryText(answer);
  const hasMarkup = text.includes("<");
  const selected = hasMarkup ? visibleFinalText(text, enforceFinalTag) : text;
  const visible = stripAssistantInternalTraceLines(
    selected === text ? text : filterDeliveryText(selected),
  );
  const body = trimTextPreservingCode(
    stripInvisibleAssistantText(stripDeliveryDirectives(visible)),
  );
  if (isSilentReplyText(body)) {
    return { disposition: "silent" };
  }
  if (!body || (enforceFinalTag && !hasMarkup) || isInternalFormattingArtifact(body)) {
    return { disposition: "empty" };
  }
  return { disposition: "visible", text: body };
}

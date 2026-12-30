import {
  plainToolCallTransform,
  stripAssistantInternalTraceLines,
  stripInvisibleAssistantText,
  stripLegacyBracketToolCallBlocks,
  stripMinimaxToolCallXml,
  stripRelevantMemoriesTags,
} from "./assistant-text-transforms.js";
import { orderDeliveryStages } from "./delivery-stages.js";
import {
  stripDowngradedToolCallText,
  stripToolCallArguments,
} from "./downgraded-tool-call-text.js";
import { findFinalTagMatches, visibleFinalText } from "./final-tags.js";
import { stripDeliveryDirectives } from "./inline-reply-tags.js";
import { stripModelSpecialTokens } from "./model-special-token-transform.js";
import { stripReasoningTagsFromMarkdown } from "./reasoning-tags-batch.js";
import { assembleReplyBlocks } from "./reply-blocks.js";
import { isInternalFormattingArtifact, isSilentReplyText } from "./reply-tokens.js";
import { stripToolCallXmlTags } from "./tool-call-xml-transform.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

const stripTools = (text: string, preserveUnclosed = false) =>
  stripToolCallXmlTags(text, {
    stripFunctionCallsXmlPayloads: true,
    stripFunctionResponseAfterPluralToolCalls: true,
    preserveUnclosed,
  });

function deliveryStages(preserveUnclosed: boolean) {
  return orderDeliveryStages<(text: string) => string>({
    minimax: (text) => stripMinimaxToolCallXml(text, { recoverUnclosed: !preserveUnclosed }),
    modelTokens: stripModelSpecialTokens,
    memories: (text) => stripRelevantMemoriesTags(text, preserveUnclosed),
    xml: (text) => stripTools(text, preserveUnclosed),
    legacy: (text) => stripLegacyBracketToolCallBlocks(text, preserveUnclosed),
    plain: plainToolCallTransform,
    downgraded: preserveUnclosed ? stripToolCallArguments : stripDowngradedToolCallText,
  });
}

const delivery = deliveryStages(false);
const closed = deliveryStages(true);

function filterDeliveryText(source: string, stages = delivery): string {
  let text = source;
  for (const transform of stages) {
    text = transform(text);
    if (!text) {
      break;
    }
  }
  return text;
}

function prepareDeliveryText(source: string): string {
  if (!source.includes("<")) {
    return source;
  }
  let markdown = source;
  if (source.includes("~~~") || source.includes("```")) {
    const opening = findFinalTagMatches(source)[0];
    if (opening && !opening.isClose && !opening.isSelfClosing) {
      const end = opening.index + opening.text.length;
      if (source.startsWith("~~~", end) || source.startsWith("```", end)) {
        markdown = source.slice(0, end) + "\n" + source.slice(end);
      }
    }
  }
  const text = filterDeliveryText(markdown, closed);
  return stripAssistantInternalTraceLines(text, true);
}

export function prepareDeliveryBlocks(blocks: readonly string[]): readonly string[] {
  if (!blocks.some((block) => block.includes("<") || block.includes("["))) {
    return blocks;
  }
  const assembled = assembleReplyBlocks(blocks);
  const source = assembled.filter(Boolean).join("\n");
  const text = prepareDeliveryText(source);
  if (source === text) {
    return assembled;
  }
  return blocks.map((_, index) => (index === blocks.length - 1 ? text : ""));
}

export function resolveReplyDisposition(
  source: string,
  enforceFinalTag: boolean,
): { disposition: "empty" | "silent" } | { disposition: "visible"; text: string } {
  const answer = source.includes("<")
    ? stripReasoningTagsFromMarkdown(prepareDeliveryText(source), {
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

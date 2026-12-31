import {
  plainToolCallTransform,
  protectClosedReasoning,
  stripAssistantInternalTraceLines,
  stripInvisibleAssistantText,
  stripLegacyBracketToolCallBlocks,
  stripMinimaxToolCallXml,
  stripRelevantMemoriesTags,
  stripTraceLinesBeforeDelivery,
} from "./assistant-text-transforms.js";
import { orderDeliveryStages } from "./delivery-stages.js";
import {
  stripDowngradedToolCallText,
  stripToolCallArguments,
} from "./downgraded-tool-call-text.js";
import { visibleFinalText } from "./final-tags.js";
import { stripDeliveryDirectives } from "./inline-reply-tags.js";
import { findMarkdownCodeRegions } from "./markdown-code-regions.js";
import { stripModelSpecialTokens } from "./model-special-token-transform.js";
import { stripReasoningTagsFromMarkdown } from "./reasoning-tags-batch.js";
import { assembleReplyBlocks, assembleReplyFences } from "./reply-blocks.js";
import { isInternalFormattingArtifact, isSilentReplyText } from "./reply-tokens.js";
import { stripToolCallXmlTagsInternal } from "./tool-call-xml-transform.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

const stripTools = (text: string, preserveUnclosed = false) =>
  stripToolCallXmlTagsInternal(
    text,
    {
      stripFunctionCallsXmlPayloads: true,
      stripFunctionResponseAfterPluralToolCalls: true,
      preserveUnclosed,
    },
    false,
    (input) => {
      const regions = findMarkdownCodeRegions(input);
      if (preserveUnclosed) {
        protectClosedReasoning(input, regions);
      }
      return regions;
    },
  );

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
  const isolated =
    source.includes("<") && source.includes("[")
      ? stripLegacyBracketToolCallBlocks(source, true)
      : source;
  const text =
    isolated.includes("<") || isolated.includes("[")
      ? filterDeliveryText(isolated, closed)
      : isolated;
  return stripTraceLinesBeforeDelivery(text);
}

export function prepareDeliveryBlocks(
  blocks: readonly string[],
  startsItem?: (index: number) => boolean,
  ordinaryFinal = false,
): readonly string[] {
  const markup = blocks.some((block) => block.includes("<") || block.includes("["));
  const assembled =
    ordinaryFinal && blocks.some((block) => /[`~]$/.test(block))
      ? assembleReplyFences(blocks, startsItem, "history")
      : markup
        ? assembleReplyBlocks(blocks, undefined, startsItem)
        : assembleReplyFences(blocks, startsItem);
  if (!markup && assembled === blocks) {
    return blocks;
  }
  const source = assembled.filter(Boolean).join("\n");
  const text = markup ? prepareDeliveryText(source) : source;
  if (source === text && (assembled.at(-1) || !source)) {
    return assembled;
  }
  return blocks.map((_, index) => (index === blocks.length - 1 ? text : ""));
}

export function resolveReplyDisposition(
  source: string,
  enforceFinalTag: boolean,
): { disposition: "empty" | "silent" } | { disposition: "visible"; text: string } {
  const prepared = prepareDeliveryText(source);
  const answer = prepared.includes("<")
    ? stripReasoningTagsFromMarkdown(prepared, {
        mode: "strict",
        scope: "all",
      })
    : prepared;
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

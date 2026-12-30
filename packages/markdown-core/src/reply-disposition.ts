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
import { leadingDeliveryDirectiveEnd } from "./inline-reply-tags.js";
import { stripModelSpecialTokens } from "./model-special-token-transform.js";
import { stripReasoningTagsFromMarkdown } from "./reasoning-tags-batch.js";
import { isInternalFormattingArtifact, isSilentReplyText } from "./reply-tokens.js";
import { stripToolCallXmlTags } from "./tool-call-xml-transform.js";

const stripTools = (text: string) =>
  stripToolCallXmlTags(text, {
    stripFunctionCallsXmlPayloads: true,
    stripFunctionResponseAfterPluralToolCalls: true,
  });

const delivery = orderDeliveryStages<(text: string) => string>({
  minimax: stripMinimaxToolCallXml,
  modelTokens: stripModelSpecialTokens,
  memories: stripRelevantMemoriesTags,
  xml: stripTools,
  trace: stripAssistantInternalTraceLines,
  legacy: stripLegacyBracketToolCallBlocks,
  plain: plainToolCallTransform,
  downgraded: stripDowngradedToolCallText,
});

export function resolveReplyDisposition(
  source: string,
  enforceFinalTag: boolean,
): "empty" | "silent" | "visible" {
  const answer = source.includes("<")
    ? stripReasoningTagsFromMarkdown(source, { mode: "strict", scope: "all" })
    : source;
  const text = enforceFinalTag && answer.includes("<") ? stripTools(answer) : answer;
  const hasMarkup = text.includes("<");
  let visible = hasMarkup ? visibleFinalText(text, enforceFinalTag) : text;
  for (const transform of delivery) {
    visible = transform(visible);
    if (!visible) {
      return "empty";
    }
  }
  const start = visible.includes("[[") ? leadingDeliveryDirectiveEnd(visible, undefined, true) : 0;
  const body = stripInvisibleAssistantText(visible.slice(start)).trim();
  if (isSilentReplyText(body)) {
    return "silent";
  }
  if (!body || (enforceFinalTag && !hasMarkup) || isInternalFormattingArtifact(body)) {
    return "empty";
  }
  return "visible";
}

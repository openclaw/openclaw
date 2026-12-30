import { visibleFinalText } from "./final-tags.js";
import { leadingDeliveryDirectiveEnd } from "./inline-reply-tags.js";
import { stripReasoningTagsFromMarkdown } from "./reasoning-tags-batch.js";
import { isInternalFormattingArtifact, isSilentReplyText } from "./reply-tokens.js";
import { stripToolCallXmlTags } from "./tool-call-xml-transform.js";

export function resolveReplyDisposition(
  source: string,
  enforceFinalTag: boolean,
): "empty" | "silent" | "visible" {
  const options = { stripFunctionCallsXmlPayloads: true };
  const answer = source.includes("<")
    ? stripReasoningTagsFromMarkdown(source, { mode: "strict", scope: "all" })
    : source;
  const text = answer.includes("<") ? stripToolCallXmlTags(answer, options) : answer;
  const hasMarkup = text.includes("<");
  const selected = hasMarkup ? visibleFinalText(text, enforceFinalTag) : text;
  const visible = selected === text ? selected : stripToolCallXmlTags(selected, options);
  const start = visible.includes("[[") ? leadingDeliveryDirectiveEnd(visible, undefined, true) : 0;
  const body = visible.slice(start).trim();
  if (isSilentReplyText(body)) {
    return "silent";
  }
  if (!body || (enforceFinalTag && !hasMarkup) || isInternalFormattingArtifact(body)) {
    return "empty";
  }
  return "visible";
}

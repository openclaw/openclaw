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
  const withoutTools = source.includes("<") ? stripToolCallXmlTags(source, options) : source;
  const text = withoutTools.includes("<")
    ? stripReasoningTagsFromMarkdown(withoutTools, { mode: "strict", scope: "all" })
    : withoutTools;
  const hasMarkup = text.includes("<");
  const selected = hasMarkup ? visibleFinalText(text, enforceFinalTag) : text;
  const visible = selected === withoutTools ? selected : stripToolCallXmlTags(selected, options);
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

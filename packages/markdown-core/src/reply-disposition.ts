import { visibleFinalText } from "./final-tags.js";
import { leadingDeliveryDirectiveEnd } from "./inline-reply-tags.js";
import { stripReasoningTagsFromMarkdown } from "./reasoning-tags-batch.js";
import { isSilentReplyText } from "./silent-reply.js";
import { stripToolCallXmlTags } from "./tool-call-xml-transform.js";

export function resolveReplyDisposition(
  source: string,
  enforceFinalTag: boolean,
): "empty" | "silent" | "visible" {
  const text = source.includes("<")
    ? stripReasoningTagsFromMarkdown(source, { mode: "strict", scope: "all" })
    : source;
  const hasMarkup = text.includes("<");
  const visible = hasMarkup
    ? stripToolCallXmlTags(visibleFinalText(text, enforceFinalTag), {
        stripFunctionCallsXmlPayloads: true,
      })
    : text;
  const start = visible.includes("[[") ? leadingDeliveryDirectiveEnd(visible, undefined, true) : 0;
  const body = visible.slice(start).trim();
  if (isSilentReplyText(body)) {
    return "silent";
  }
  return body && (!enforceFinalTag || hasMarkup) ? "visible" : "empty";
}

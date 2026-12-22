import { escapeChatMarkdownText } from "@openclaw/normalization-core/string-normalization";
import type { ChatSelectionAnnotation } from "./chat-types.ts";

export function formatChatSelectionQuote(annotation: ChatSelectionAnnotation): string {
  let paragraph = false;
  let literal = false;
  const prepared = annotation.quoteText?.split("\n");
  const quote = annotation.text
    .trimEnd()
    .split("\n")
    .map((line, index) => {
      if (!line.trim()) {
        paragraph = false;
        return ">";
      }
      const indent = /^(?: {4}| {0,3}\t)/.exec(line);
      if (indent) {
        const separator = paragraph ? ">\n" : "";
        literal ||= paragraph;
        paragraph = false;
        return `${separator}>     ${literal ? line : line.slice(indent[0].length)}`;
      }
      literal = false;
      paragraph = true;
      return `> ${prepared?.[index] ?? escapeChatMarkdownText(line)}`;
    })
    .join("\n");
  const comment = annotation.comment.trim();
  return comment ? `${quote}\n\n${comment}` : quote;
}

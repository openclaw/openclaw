import { escapeMarkdownText } from "../../../../src/shared/text/escape-markdown.ts";
import type { ChatSelectionAnnotation } from "./chat-types.ts";

/** Quotes a transcript selection, followed by its comment, as message text. */
export function formatChatSelectionQuote(annotation: ChatSelectionAnnotation): string {
  let paragraph = false;
  const text = annotation.text.trimEnd();
  const offsets = annotation.mathOffsets ?? [];
  const escapedLines = [...offsets, text.length]
    .map((end, index) => {
      const part = text.slice(offsets[index - 1] ?? 0, end);
      // Only actual equations are Markdown. Literal opening brackets and parentheses cannot start math.
      return index % 2
        ? part
        : escapeMarkdownText(part).replaceAll("\\[", "&#91;").replaceAll("\\(", "&#40;");
    })
    .join("")
    .split("\n");
  const quote = text
    .split("\n")
    .map((line, index) => {
      if (!line.trim()) {
        paragraph = false;
        return ">";
      }
      // Indented code cannot interrupt a paragraph. Its contents are already literal.
      const indent = !paragraph && /^(?: {4}| {0,3}\t)/.exec(line);
      if (indent) {
        return `>     ${line.slice(indent[0].length)}`;
      }
      paragraph = true;
      return `> ${escapedLines[index]}`;
    })
    .join("\n");
  const comment = annotation.comment.trim();
  return comment ? `${quote}\n\n${comment}` : quote;
}

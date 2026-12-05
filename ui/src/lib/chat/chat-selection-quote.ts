import { escapeMarkdownText } from "../../../../src/shared/text/escape-markdown.ts";
import type { ChatSelectionAnnotation } from "./chat-types.ts";

/** Quotes a transcript selection, followed by its comment, as message text. */
export function formatChatSelectionQuote(annotation: ChatSelectionAnnotation): string {
  let paragraph = false;
  const quote = annotation.text
    .trimEnd()
    .split("\n")
    .map((line) => {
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
      // Backslash-escaped opening brackets and parentheses start math in the transcript.
      const literal = escapeMarkdownText(line)
        .replaceAll("\\[", "&#91;")
        .replaceAll("\\(", "&#40;");
      return `> ${literal}`;
    })
    .join("\n");
  const comment = annotation.comment.trim();
  return comment ? `${quote}\n\n${comment}` : quote;
}

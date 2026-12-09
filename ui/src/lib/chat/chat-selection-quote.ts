import { escapeMarkdownText } from "../../../../src/shared/text/escape-markdown.ts";
import type { ChatSelectionAnnotation } from "./chat-types.ts";

export function escapeChatSelectionText(text: string): string {
  // Backslash-escaped opening brackets and parentheses start math in the transcript.
  return escapeMarkdownText(text).replaceAll("\\[", "&#91;").replaceAll("\\(", "&#40;");
}

/** Quotes a transcript selection, followed by its comment, as message text. */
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
        literal = false;
        return ">";
      }
      const indent = /^(?: {4}| {0,3}\t)/.exec(line);
      if (indent) {
        if (paragraph) {
          // Indented code cannot interrupt a paragraph. End the paragraph so the
          // code run keeps its original indentation as literal content.
          paragraph = false;
          literal = true;
          return `>\n>     ${line}`;
        }
        if (literal) {
          return `>     ${line}`;
        }
        // Standalone indented code: its leading marker is already literal.
        return `>     ${line.slice(indent[0].length)}`;
      }
      literal = false;
      paragraph = true;
      return `> ${prepared?.[index] ?? escapeChatSelectionText(line)}`;
    })
    .join("\n");
  const comment = annotation.comment.trim();
  return comment ? `${quote}\n\n${comment}` : quote;
}

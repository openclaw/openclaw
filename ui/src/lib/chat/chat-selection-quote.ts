import { escapeMarkdownText } from "../../../../src/shared/text/escape-markdown.ts";
import type { ChatSelectionAnnotation } from "./chat-types.ts";

export function escapeChatSelectionText(text: string): string {
  // Backslash-escaped opening brackets and parentheses start math in the transcript.
  return escapeMarkdownText(text).replaceAll("\\[", "&#91;").replaceAll("\\(", "&#40;");
}

/** Quotes a transcript selection, followed by its comment, as message text. */
export function formatChatSelectionQuote(annotation: ChatSelectionAnnotation): string {
  let paragraph = false;
  const prepared = annotation.quoteText?.split("\n");
  const fenced = prepared !== undefined && /^`{3,}$/.test(prepared[0] ?? "");
  const lines = fenced ? prepared : annotation.text.trimEnd().split("\n");
  const quote = lines
    .map((line, index) => {
      if (fenced) {
        return `> ${line}`;
      }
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
      return `> ${prepared?.[index] ?? escapeChatSelectionText(line)}`;
    })
    .join("\n");
  const comment = annotation.comment.trim();
  return comment ? `${quote}\n\n${comment}` : quote;
}

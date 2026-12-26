import MarkdownIt, { type MarkdownIt as MarkdownParser } from "markdown-it";
import {
  EmojiTargetResolver as SharedEmojiTargetResolver,
  emojiForShortcode,
  isInlineEmojiLiteralContext,
  suggestEmoji,
  type EmojiTarget,
} from "../../../../src/shared/emoji-shortcodes.js";

export { emojiForShortcode, suggestEmoji, type EmojiTarget };

let contextParser: MarkdownParser | undefined;

function isLiteralContext(value: string, start: number, caret: number): boolean {
  if (value.trimStart().startsWith("/")) {
    return true;
  }
  const draft = value.slice(0, caret);
  const line = draft.split("\n").length - 1;
  let activeLine = false;
  let inline: string | undefined;
  contextParser ??= new MarkdownIt().disable([
    "inline",
    "linkify",
    "replacements",
    "smartquotes",
    "text_join",
  ]);
  for (const token of contextParser.parse(draft, {})) {
    if (token.map) {
      activeLine = token.map[0] <= line && token.map[1] > line;
    }
    if (!activeLine) {
      continue;
    }
    if (["fence", "code_block", "html_block"].includes(token.type)) {
      return true;
    }
    if (token.type === "inline" && token.content) {
      inline = token.content;
    }
  }
  if (inline === undefined) {
    return true;
  }
  return isInlineEmojiLiteralContext(inline, caret - start);
}

export class EmojiTargetResolver extends SharedEmojiTargetResolver {
  constructor() {
    super({ isLiteralContext });
  }
}

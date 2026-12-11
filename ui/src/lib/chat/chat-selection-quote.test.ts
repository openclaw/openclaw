// @vitest-environment node
import MarkdownIt from "markdown-it";
import { expect, it } from "vitest";
import { escapeChatSelectionText, formatChatSelectionQuote } from "./chat-selection-quote.ts";

it("keeps a selected function and its indented body inside the quoted code block", () => {
  const text = "def greet():\n    return 'hello'";
  const quote = formatChatSelectionQuote({
    text,
    quoteText: "```\ndef greet():\n    return 'hello'\n```",
    start: 0,
    end: text.length,
    sessionKey: "agent:main:main",
    comment: "Review **this**.",
  });

  expect(new MarkdownIt().render(quote)).toBe(
    "<blockquote>\n<pre><code>def greet():\n    return 'hello'\n</code></pre>\n</blockquote>\n<p>Review <strong>this</strong>.</p>\n",
  );
});

it("keeps standalone indented code literal beside prepared math", () => {
  const parts = ["Equation ", "$x$", "\n\n    x += 1"];
  const text = parts.join("");
  const quote = formatChatSelectionQuote({
    text,
    quoteText: parts
      .map((part, index) => (index % 2 ? part : escapeChatSelectionText(part)))
      .join(""),
    start: 0,
    end: text.length,
    sessionKey: "agent:main:main",
    comment: "",
  });

  expect(new MarkdownIt().render(quote)).toBe(
    "<blockquote>\n<p>Equation $x$</p>\n<pre><code>x += 1\n</code></pre>\n</blockquote>\n",
  );
});

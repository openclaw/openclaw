import { beforeAll, expect, it } from "vitest";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { htmlFragment, toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { MARKDOWN_CHAR_LIMIT, toSanitizedMarkdownHtml } from "./markdown.ts";

const options = { fileLinks: true, parseLimit: MARKDOWN_CHAR_LIMIT, sessionLinks: true };
const findOptions = { parseLimit: MARKDOWN_CHAR_LIMIT, assistant: true };

const textual = [
  "Para **bold** text.", "- item", "- item\n  continued", "-", "1. one\n2. two", "3) three", "+ plus",
  "  - nested", "    code line", "> quote", "> [open", ">", "> - q item", "# Head", "#", "Setext\n---",
  "***", "```", "```js\nconst a = 1;\n```", "~~~\nx\n~~~", "````\n```\n````", "- ```\n  x\n  ```",
  "> ```\n> y\n> ```", "[open", "`code` span", "**unfinished", "src/one/a.ts and src/two/a.ts",
  "Assistant: hi", "term\n: def", "trail\\", "&amp;",
];
const blocks = [
  ...textual,
  "$$", "$$\nx^2\n$$", "\\[\ny\n\\]", "a | b\n--|--\n1 | 2", "[ref]: /docs", "See [ref].", "<details>",
  "<summary>Logs</summary>", "</details>", "<div>", "</div>", "<v>", "<!c", "-->", "<pre>", "</pre>",
  "text <b>html</b>", "![img](media/a.png)", "- [ ] task", "```json\n{\"a\":1}\n```",
];

let seed = 0;
const random = (below: number) => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return Math.floor((seed / 2 ** 32) * below);
};
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;

function compose(list: readonly string[]): string {
  let source = "";
  for (let count = 1 + random(8); count > 0; count -= 1) {
    source += pick(list) + pick(["\n", "\n\n", "\n", " "]);
  }
  return random(8) === 0 ? source.replaceAll("\n", "\r\n") : source;
}

function cuts(source: string, start = 0): number[] {
  const step = pick([1, 2, 5, 13, 40]);
  const ends: number[] = [];
  for (let end = start; end < source.length; ) {
    end = Math.min(source.length, end + 1 + random(step));
    ends.push(end);
  }
  return ends;
}

const dom = (html: string) => htmlFragment(html).innerHTML.replace(/>\s+</g, "><").trim();
const words = (text: string) => text.replace(/\s+/g, " ").trim();
const characters = (text: string) => text.normalize("NFC").replace(/[\s\uFFFC]/gu, "");

function shown(html: string): string {
  const bubble = htmlFragment(html);
  bubble
    .querySelectorAll(".code-block-header, button, .markdown-code-toolbar")
    .forEach((chrome) => chrome.remove());
  return characters(bubble.textContent ?? "");
}

let freshKeys = 0;
function expectSameAsFresh(source: string, ends: number[], key: string, matchBubble: boolean) {
  const owner = {};
  for (const end of ends) {
    const prefix = source.slice(0, end);
    const label = JSON.stringify({ key, end, prefix: prefix.slice(-200) });
    const freshKey = `fresh-${(freshKeys += 1)}`;
    const html = toStreamingMarkdownParts(prefix, options, key).join("");
    expect(dom(html), label).toBe(
      dom(toStreamingMarkdownParts(prefix, options, freshKey).join("")),
    );
    const found = markdownVisibleTexts(owner, prefix, { ...findOptions, streamKey: key }).texts;
    expect(found.map(words), label).toEqual(
      markdownVisibleTexts({}, prefix, { ...findOptions, streamKey: freshKey }).texts.map(words),
    );
    if (matchBubble) {
      expect(characters(found[0]!), label).toBe(shown(html));
    }
  }
}

beforeAll(async () => {
  await waitForSolid(() => {
    expect(toSanitizedMarkdownHtml("```ts\nconst ready = true;\n```")).toContain("hljs-keyword");
    expect(toSanitizedMarkdownHtml("```js\nconst ready = 1;\n```")).toContain("hljs-keyword");
  });
  toSanitizedMarkdownHtml("$$x$$");
});

it.each([
  "- ```\n```\n-",
  "$$\n$$[",
  "$$\n$$\n-",
  "\\[\n\\]*n",
  "-\n$$\n$$\n$$",
  "- item\n$$\n\n**unfinished\n$$\nx^2\n$$\n",
  "<v>\n```\n```\ns\n\n",
  "$$\n<!c\n```\n```\n:\n\n",
])("matches a fresh parse at every split of %j", (source) => {
  for (let cut = 1; cut < source.length; cut += 1) {
    expectSameAsFresh(source, [cut, source.length], `split-${source}-${cut}`, false);
  }
});

it.each([
  ["mixed blocks", blocks, false],
  ["textual blocks", textual, true],
])("matches a fresh parse and Find across random chunking of %s", (name, list, matchBubble) => {
  for (let document = 1; document <= 60; document += 1) {
    seed = document;
    const source = compose(list);
    for (let round = 0; round < 2; round += 1) {
      expectSameAsFresh(source, cuts(source), `${name}-${document}-${round}`, matchBubble);
    }
  }
});

it.each([
  ["- unfinished item words\n", "# Summary\n**Done**\n"],
  ["> quoted words here\n", "\nThen **done**.\n"],
  ["| a | b |\n", "\n```js\nconst a = 1;\n```\n"],
  [`${"word ".repeat(10)}\n\n`, "- item\n$$\nx^2\n$$\n<div>\n"],
])("matches a fresh parse while %j crosses the live budget", (unit, added) => {
  const head = unit.startsWith("|") ? "a | b\n--|--\n" : "";
  const filler = `${head}${unit.repeat(Math.floor((39_990 - head.length) / unit.length))}`;
  const source = filler + added;
  expectSameAsFresh(source, [filler.length - 7, ...cuts(source, filler.length)], `budget-${unit}`, false);
});

import { expect, it, vi } from "vitest";
import { markdownHighlightingPending, markdownHighlightingReady } from "./markdown-code-blocks.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { htmlFragment, toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { MARKDOWN_CHAR_LIMIT, toSanitizedMarkdownHtml } from "./markdown.ts";

const parserWork = vi.hoisted(() => {
  vi.resetModules();
  return { characters: 0 };
});

vi.mock(import("./markdown-parser.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createMarkdownParser: (...args: Parameters<typeof actual.createMarkdownParser>) => {
      const parser = actual.createMarkdownParser(...args);
      const parseBlock = parser.block.parse.bind(parser.block);
      parser.block.parse = ((...blockArgs: Parameters<typeof parseBlock>) => {
        parserWork.characters += blockArgs[0].length;
        return parseBlock(...blockArgs);
      }) as typeof parseBlock;
      return parser;
    },
  };
});

const options = { fileLinks: true, parseLimit: MARKDOWN_CHAR_LIMIT, sessionLinks: true };
const findOptions = { parseLimit: MARKDOWN_CHAR_LIMIT, assistant: true };

it("adds no image actions for relative sources where relative links are off", () => {
  const markdown = "![diagram](media/a.png) [![thumb](media/b.png)](https://example.com/page)";
  const html = toSanitizedMarkdownHtml(markdown, { relativeLinks: false, interactiveImages: true });
  expect(html).not.toContain('href="media/');
  expect(html).not.toContain("data-image-src");
});

function characters(text: string): string {
  return text.normalize("NFC").replace(/[\s\uFFFC]/gu, "");
}

function bubbleText(source: string, streamKey: string): string {
  const bubble = htmlFragment(toStreamingMarkdownParts(source, options, streamKey).join(""));
  bubble
    .querySelectorAll(".code-block-header, button, .markdown-code-toolbar")
    .forEach((chrome) => chrome.remove());
  return characters(bubble.textContent ?? "");
}

function findText(owner: object, source: string, streamKey: string): string {
  return characters(markdownVisibleTexts(owner, source, { ...findOptions, streamKey }).texts[0]!);
}

const code = "const a = 1;";
const blocks = {
  none: "Plain **middle** text.",
  fence: `\`\`\`ts\n${code}\n\`\`\``,
  "quoted fence": `> Quoted **lead**\n> \`\`\`ts\n> ${code}\n> \`\`\``,
  "list fence": `- Item **lead**\n\n  ~~~ts\n  ${code}\n  ~~~`,
  "indented code": `    ${code}\n    **not bold**`,
};
const tails = {
  short: "Then **done**.",
  long: `Then **done**. ${"tail ".repeat(9_000)}`,
  "unfinished emphasis": "Then **unfinished",
  "unfinished long emphasis": `${"tail ".repeat(9_000)}**unfinished`,
  "open fence": "```js\nlet **b** = 2;",
  "long reference definition": `See **this** [proof].\n\n${"tail ".repeat(9_000)}\n\n[proof]: https://example.com/proof\n`,
  "new block": "Done.\n\n```js\nlet c = 3;\n```\n\nAfter **all**.",
};
const prefixes = { short: "", long: `${"word ".repeat(10_000)}\n\n` };
const cases = Object.entries(prefixes).flatMap(([prefixName, prefix]) =>
  Object.entries(blocks).flatMap(([blockName, block]) =>
    Object.entries(tails).map(([tailName, tail]) => {
      const head = `Use **blue** and [docs](https://example.com) now\n\n${prefix}`;
      const complete = `${head}${block}\n\n${tail}`;
      return {
        name: `${prefixName} prefix, ${blockName}, ${tailName} tail`,
        deltas: [`Use **blue** and [docs](https://example.com) now\n\n`, head, complete],
        complete,
      };
    }),
  ),
);

const unmounted = {
  "first delta over the live budget": `- Use **blue** now ${"item ".repeat(10_000)}`,
  "first delta under the live budget": "- Use **blue** now",
  "first delta with code": `\`\`\`ts\n${code}\n\`\`\`\n\nUse **blue** now`,
};

function disagreements(phase: string): string[] {
  const failed: string[] = [];
  const check = (label: string, shown: string, found: string) => {
    if (shown !== found) {
      let at = 0;
      while (at < shown.length && shown[at] === found[at]) {
        at += 1;
      }
      failed.push(
        `${phase}: ${label}: shows ${JSON.stringify(shown.slice(at, at + 40))}, finds ${JSON.stringify(found.slice(at, at + 40))}`,
      );
    }
  };
  for (const { name, deltas, complete } of cases) {
    for (const findFirst of [false, true]) {
      const key = `${phase}-${findFirst}-${name}`;
      const owner = {};
      toStreamingMarkdownParts(deltas[0]!, options, key);
      for (const delta of deltas) {
        if (findFirst) {
          const found = findText(owner, delta, key);
          check(`${name}, Find first`, bubbleText(delta, key), found);
        } else {
          const shown = bubbleText(delta, key);
          check(name, shown, findText(owner, delta, key));
        }
      }
    }
    const unmountedKey = `${phase}-unmounted-${name}`;
    const unmountedOwner = {};
    for (const delta of deltas) {
      const found = findText(unmountedOwner, delta, unmountedKey);
      check(`${name}, Find before mount`, bubbleText(delta, unmountedKey), found);
    }
    const key = `${phase}-mid-${name}`;
    for (const delta of deltas) {
      toStreamingMarkdownParts(delta, options, key);
    }
    check(
      `${name}, Find opened mid-stream`,
      bubbleText(complete, key),
      findText({}, complete, key),
    );
  }
  for (const [label, source] of [
    ...Object.entries(unmounted),
    ...cases.map(({ name, complete }) => [name, complete] as const),
  ]) {
    const key = `${phase}-never-mounted-${label}`;
    const found = findText({}, source, key);
    check(`${label}, Find before the first bubble`, bubbleText(source, key), found);
  }
  return failed;
}

it("prepares Find before mount with the code rendering the reply bubble uses", () => {
  const source = `\`\`\`ts\n${`${code}\n`.repeat(320)}\`\`\`\n\n${"Paragraph is **bold**.\n\n".repeat(2_000)}`;
  const found = findText({}, source, "deferred-fence");
  expect(found).not.toContain("**bold**");
  expect(markdownHighlightingPending()).toBe(false);
});

it("does not reparse the formatted prefix on every delta while highlighting loads", () => {
  const source = `\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${"Paragraph is **bold**.\n\n".repeat(5_000)}`;
  parserWork.characters = 0;
  for (let end = 42_000; end < source.length + 1400; end += 1400) {
    toStreamingMarkdownParts(source.slice(0, end), options, "pending-work");
    markdownVisibleTexts({}, source.slice(0, end), { ...findOptions, streamKey: "pending-work" });
  }
  expect(markdownHighlightingReady()).toBe(false);
  expect(parserWork.characters).toBeLessThan(source.length * 4);
});

it("searches exactly what the live reply shows before and after highlighting loads", async () => {
  expect(markdownHighlightingReady()).toBe(false);
  expect(disagreements("pending")).toEqual([]);

  const retained = `Use **blue** now\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${"tail ".repeat(9_000)}`;
  const owner = {};
  expect(bubbleText(retained, "retained")).toContain("**blue**");
  expect(findText(owner, retained, "retained")).toContain("**blue**");

  await vi.waitFor(() => expect(markdownHighlightingReady()).toBe(true));
  expect(findText(owner, retained, "retained")).toContain("Usebluenow");
  expect(bubbleText(retained, "retained")).toContain("Usebluenow");
  expect(disagreements("ready")).toEqual([]);
});

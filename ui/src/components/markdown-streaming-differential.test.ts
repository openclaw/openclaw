import { beforeAll, describe, expect, it, vi } from "vitest";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { htmlFragment, toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { MARKDOWN_CHAR_LIMIT, toSanitizedMarkdownHtml } from "./markdown.ts";

const parserWork = vi.hoisted(() => {
  vi.resetModules();
  return { lengths: [] as number[], codeSpanCharacters: 0 };
});

vi.mock(
  import("../../../packages/markdown-core/src/markdown-code-regions.js"),
  async (importOriginal) => {
    const actual = await importOriginal();
    return {
      ...actual,
      findMarkdownCodeSpans: (markdown: string) => {
        parserWork.codeSpanCharacters += markdown.length;
        return actual.findMarkdownCodeSpans(markdown);
      },
    };
  },
);

vi.mock(import("./markdown-parser.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createMarkdownParser: (...args: Parameters<typeof actual.createMarkdownParser>) => {
      const parser = actual.createMarkdownParser(...args);
      const parseBlock = parser.block.parse.bind(parser.block);
      parser.block.parse = ((...blockArgs: Parameters<typeof parseBlock>) => {
        parserWork.lengths.push(blockArgs[0].length);
        return parseBlock(...blockArgs);
      }) as typeof parseBlock;
      return parser;
    },
  };
});

const options = { fileLinks: true, parseLimit: MARKDOWN_CHAR_LIMIT, sessionLinks: true };
const findOptions = { parseLimit: MARKDOWN_CHAR_LIMIT, assistant: true };

function dom(html: string): string {
  return htmlFragment(html).innerHTML.replace(/>\s+</g, "><").trim();
}

beforeAll(async () => {
  await waitForSolid(() => {
    expect(toSanitizedMarkdownHtml("```ts\nconst ready = true;\n```")).toContain("hljs-keyword");
    expect(toSanitizedMarkdownHtml("```js\nconst ready = 1;\n```")).toContain("hljs-keyword");
  });
  toSanitizedMarkdownHtml("$$x$$");
});

describe("chunked streaming matches a one-shot render", () => {
  it.each([
    ["an indented fence closer", "- ```js\n  const a = 1;\n\n  const b = 2;\n  ```\n\n"],
    ["an empty first list item", "-\n\n- one\n\n  continued para\n\n- two\n\n"],
    ["a new list after a list closed by a heading", "- item\n# Head\n\n- outer\n\n- one\n-"],
    ["a disclosure after a closed list", "- item\n# Head\n\n<details>\n\n- item\n\n</details>\n\n"],
    ["unclosed math after a list", "- outer\n    - nested\n\n$$\nx^2\n\n+ y\n$$\n\n"],
    ["a definition after a blank quote line", "> [open\n>\n> [ref]: /docs\n\nSee [ref].\n\n"],
    ["a definition after a broken label", "See [x].\n\n[open\n# H\n[x]: /x\n\n"],
    ["a definition inside a disclosure", "See [x].\n\n<details>\n[open\n# H\n[x]: /x\n\n"],
    [
      "a later shared file basename",
      "See src/one/a.ts.\n\nAlso src/two/a.ts.\n\nThen src/two/a.ts.\n\n",
    ],
  ])("%s", (name, markdown) => {
    for (const source of [markdown, markdown.replaceAll("\n", "\r\n")]) {
      const owner = {};
      const key = `${name}-${source.length}`;
      for (let end = 1; end <= source.length; end += 1) {
        const prefix = source.slice(0, end);
        expect(dom(toStreamingMarkdownParts(prefix, options, key).join("")), prefix).toBe(
          dom(toStreamingMarkdownParts(prefix, options).join("")),
        );
        toStreamingMarkdownParts(prefix, options, `fresh-${key}-${end}`);
        expect(
          markdownVisibleTexts(owner, prefix, { ...findOptions, streamKey: key }).texts,
          prefix,
        ).toEqual(
          markdownVisibleTexts({}, prefix, { ...findOptions, streamKey: `fresh-${key}-${end}` })
            .texts,
        );
      }
      expect(dom(toStreamingMarkdownParts(source, options, key).join(""))).toBe(
        dom(toSanitizedMarkdownHtml(source, options)),
      );
    }
  });
});

describe("incremental parser work", () => {
  const paragraphs = Array.from({ length: 1500 }, (_, i) => `Paragraph ${i} is **bold**.\n\n`).join(
    "",
  );

  function work(source: string, run: (prefix: string) => void): number {
    parserWork.lengths.length = 0;
    for (let end = 1400; end < source.length + 1400; end += 1400) {
      run(source.slice(0, end));
    }
    return parserWork.lengths.reduce((total, length) => total + length, 0);
  }

  it.each([
    ["completed paragraphs", paragraphs],
    [
      "paragraphs after a completed disclosure",
      `<details>\n<summary>Logs</summary>\n\nBody.\n\n</details>\n\n${paragraphs}`,
    ],
  ])("renders and searches %s without reparsing the prefix", (name, source) => {
    const key = `work-${name}`;
    expect(work(source, (prefix) => toStreamingMarkdownParts(prefix, options, key))).toBeLessThan(
      source.length * 3,
    );
    const owner = {};
    for (const [order, findFirst] of [false, true].entries()) {
      const streamKey = `find-${order}-${name}`;
      toStreamingMarkdownParts(source.slice(0, 1400), options, streamKey);
      expect(
        work(source, (prefix) => {
          if (!findFirst) {
            toStreamingMarkdownParts(prefix, options, streamKey);
          }
          markdownVisibleTexts(owner, prefix, { ...findOptions, streamKey });
          if (findFirst) {
            toStreamingMarkdownParts(prefix, options, streamKey);
          }
        }),
      ).toBeLessThan(source.length * 6);
    }
  });

  it("classifies only appended text once a prefix with a code fence is verified", () => {
    const source = `\`\`\`js\nif (x < y) {}\n\`\`\`\n\n${paragraphs}`;
    parserWork.codeSpanCharacters = 0;
    for (let end = 1400; end < source.length + 1400; end += 1400) {
      toStreamingMarkdownParts(source.slice(0, end), options, "classified-fence");
    }
    expect(parserWork.codeSpanCharacters).toBeLessThan(source.length * 3);
  });

  it("resumes formatting once an oversized list closes", () => {
    const list = `- ${"unfinished item ".repeat(50)}\n`.repeat(60);
    const key = "oversized-list-closes";
    toStreamingMarkdownParts(list, options, key);
    const html = toStreamingMarkdownParts(
      `${list}\nAfter the **list**.\n\nNext.`,
      options,
      key,
    ).join("");
    expect(htmlFragment(html).querySelector("strong")?.textContent).toBe("list");
  });
});

describe("blocks that end an oversized list", () => {
  const item = `- ${"unfinished item ".repeat(50)}\n`;
  const lists = {
    paragraph: item.repeat(60),
    heading: `${item.repeat(60)}- # Item title\n`,
    fence: `${item.repeat(60)}- \`\`\`\n  code\n  \`\`\`\n`,
  };
  const anyItem = [
    "***",
    "___",
    "---",
    "* * *",
    "- - -",
    "_ _ _",
    " ***",
    "# Summary",
    "#",
    " # Summary",
    "> Summary",
    " > Summary",
    "```\nSummary\n```",
    "````\nSummary\n````",
    "~~~\nSummary\n~~~",
    "+ other",
    "2. two",
  ];
  const closedItem = [
    "Summary",
    "Summary\n===",
    "a | b\n--|--",
    "$$\nx\n$$",
    "\\[\nx\n\\]",
    "[unused]: /docs",
  ];
  const cases = Object.entries(lists).flatMap(([tail, list]) =>
    [...anyItem, ...(tail === "paragraph" ? [] : closedItem)].map(
      (block) => [tail, block, list] as const,
    ),
  );

  it.each(["  # Summary", "   # Summary", "  > Summary", "  ***", "  ```\nSummary\n```"])(
    "ends an oversized ordered list at a root block: %j",
    (block) => {
      const list = `1. ${"unfinished item ".repeat(50)}\n`.repeat(60);
      const key = `ordered-ender-${block}`;
      toStreamingMarkdownParts(list, options, key);
      const html = toStreamingMarkdownParts(`${list}${block}\n**Done**\n`, options, key).join("");
      expect(htmlFragment(html).querySelector("strong")?.textContent).toBe("Done");
    },
  );

  it.each(cases)("after a %s item: %j", (tail, block, list) => {
    const key = `ender-${tail}-${block}`;
    const added = `${block}\n**Done**\n`;
    const owner = {};
    toStreamingMarkdownParts(list, options, key);
    for (let end = 1; end <= added.length; end += 1) {
      const prefix = list + added.slice(0, end);
      const html = toStreamingMarkdownParts(prefix, options, key).join("");
      if (end === added.length || added[end - 1] === "\n") {
        expect(dom(html), added.slice(0, end)).toBe(
          dom(toStreamingMarkdownParts(prefix, options, `${key}-${end}`).join("")),
        );
        expect(
          markdownVisibleTexts(owner, prefix, { ...findOptions, streamKey: key }).texts,
        ).toEqual(
          markdownVisibleTexts({}, prefix, { ...findOptions, streamKey: `${key}-${end}` }).texts,
        );
      }
    }
    if (!block.startsWith("[")) {
      const html = toStreamingMarkdownParts(list + added, options, key).join("");
      expect(
        [...htmlFragment(html).querySelectorAll("strong")].map((node) => node.textContent),
      ).toContain("Done");
    }
  });

  it.each(["# Summary", "> Summary", "````\nSummary\n````"])(
    "formats after %j when a later delta first crosses the live budget",
    (block) => {
      const head = `${item.repeat(49)}${"- filler\n".repeat(10)}`;
      const list = `${head}${"- x\n".repeat(Math.floor((39_990 - head.length) / 4))}`;
      const added = `${block}${block.includes("\n") ? "" : " of everything"}\n**Done**\n`;
      expect(list.length).toBeLessThan(40_000);
      for (let cut = 1; cut <= added.indexOf("\n"); cut += 1) {
        const key = `crossing-${block}-${cut}`;
        toStreamingMarkdownParts(list + added.slice(0, cut), options, key);
        const source = list + added;
        const html = toStreamingMarkdownParts(source, options, key).join("");
        expect(dom(html), added.slice(0, cut)).toBe(
          dom(toStreamingMarkdownParts(source, options, `${key}-fresh`).join("")),
        );
      }
    },
  );

  it.each(["***", "* * *", "# Summary"])(
    "formats after %j when the whole reply arrives at once",
    (block) => {
      const list = item.repeat(49);
      const html = toStreamingMarkdownParts(
        `${list}${block}\n**Done** ${"tail ".repeat(400)}`,
        options,
        `at-once-${block}`,
      ).join("");
      expect(htmlFragment(html).querySelector("strong")?.textContent).toBe("Done");
    },
  );
});

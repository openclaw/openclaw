import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../i18n/index.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { hasFileLabelCollision } from "./file-kind.ts";
import * as markdownDetails from "./markdown-details.ts";
import { splitStableStreamingMarkdown } from "./markdown-streaming.ts";
import * as markdownText from "./markdown-text.ts";
import { htmlFragment, toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";

type SanitizerInput = { chars: number; directDom: boolean };

const workInputs = vi.hoisted(() => {
  vi.resetModules();
  return {
    sanitizer: [] as { chars: number; directDom: boolean }[],
    directDom: [] as number[],
    blockParseLengths: [] as number[],
  };
});

const streamHtml = (...args: Parameters<typeof toStreamingMarkdownParts>) =>
  toStreamingMarkdownParts(...args).join("");
const streamFragment = (...args: Parameters<typeof toStreamingMarkdownParts>) =>
  htmlFragment(streamHtml(...args));
const sanitizedChars = (start = 0) =>
  workInputs.sanitizer.slice(start).reduce((total, entry) => total + entry.chars, 0);
const directDomChars = (start = 0) =>
  workInputs.directDom.slice(start).reduce((total, length) => total + length, 0);
const renderWorkChars = (start = 0) => sanitizedChars(start) + directDomChars(start);

function sanitizerInput(input: unknown): SanitizerInput {
  if (typeof input === "string") {
    return { chars: input.length, directDom: false };
  }
  const text = (input as { textContent?: string | null } | null)?.textContent;
  return { chars: typeof text === "string" ? text.length : 0, directDom: true };
}

function withSanitizerBudget(run: () => void) {
  workInputs.sanitizer.length = 0;
  workInputs.directDom.length = 0;
  try {
    run();
    expect(workInputs.sanitizer.length + workInputs.directDom.length).toBeGreaterThan(0);
  } finally {
    workInputs.sanitizer.length = 0;
    workInputs.directDom.length = 0;
  }
}

vi.mock(import("./markdown-tokens.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    renderMarkdownTokens: (...args: Parameters<typeof actual.renderMarkdownTokens>) => {
      const fragment = actual.renderMarkdownTokens(...args);
      workInputs.directDom.push(fragment?.textContent?.length ?? 0);
      return fragment;
    },
  };
});

vi.mock(import("./markdown-parser.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createMarkdownParser: (...args: Parameters<typeof actual.createMarkdownParser>) => {
      const parser = actual.createMarkdownParser(...args);
      const parseBlock = parser.block.parse.bind(parser.block);
      type BlockParseArgs = Parameters<typeof parseBlock>;
      parser.block.parse = ((...blockArgs: BlockParseArgs) => {
        workInputs.blockParseLengths.push(blockArgs[0].length);
        return parseBlock(...blockArgs);
      }) as typeof parseBlock;
      return parser;
    },
  };
});

vi.mock(import("dompurify"), async (importOriginal) => {
  const actual = await importOriginal();
  const createDOMPurify = (...factoryArgs: Parameters<typeof actual.default>) => {
    const purifier = actual.default(...factoryArgs);
    const sanitize = purifier.sanitize.bind(purifier);
    vi.spyOn(purifier, "sanitize").mockImplementation((...args) => {
      const [input] = args;
      workInputs.sanitizer.push(sanitizerInput(input));
      return sanitize(...args);
    });
    return purifier;
  };
  return { ...actual, default: Object.assign(createDOMPurify, actual.default) };
});

beforeAll(async () => {
  await waitForSolid(() =>
    expect(toSanitizedMarkdownHtml("```ts\nconst ready = true;\n```")).toContain("hljs-keyword"),
  );
});

describe("toStreamingMarkdownParts", () => {
  it("renders completed paragraphs with linear sanitizer input", () => {
    let source = "";
    withSanitizerBudget(() => {
      for (let index = 0; index < 40; index++) {
        const paragraph = `Stable paragraph ${index} has **formatted** text.\n\n`;
        source += paragraph;
        const previousCalls = workInputs.sanitizer.length;
        const fragment = streamFragment(source, {}, "stable-render-budget");
        expect(fragment.querySelectorAll("p")).toHaveLength(index + 1);
        expect(fragment.querySelectorAll("strong")).toHaveLength(index + 1);
        const deltaChars = sanitizedChars(previousCalls);
        expect(deltaChars).toBeGreaterThan(0);
        expect(deltaChars).toBeLessThan(paragraph.length * 2);
      }
      expect(sanitizedChars()).toBeLessThan(source.length * 2);
    });
  });

  it("caches completed lists, code, and tables in the long streamed reply", () => {
    const sections = Array.from({ length: 28 }, (_, index) =>
      [
        `## Section ${index}: measured browser work`,
        "A clear explanation with **important details** and an inline `value`. The browser should remain responsive as this answer grows. Measure the complete interaction and preserve every message.",
        "- First item with a useful observation\n- Second item with a concrete result\n- Third item with the next action",
        `\`\`\`typescript\nexport function sample${index}(value: number): number {\n  const doubled = value < 0 ? 0 : value * 2;\n  return doubled + ${index};\n}\n\`\`\``,
        "| Metric | Value | Meaning |\n| --- | --- | --- |\n| Frames | 60 | Smooth rendering |\n| Input | 16 | Fast feedback |",
        "",
      ].join("\n\n"),
    );
    const prefixes = sections.map((_, index) => sections.slice(0, index + 1).join(""));
    const expected = prefixes.map((prefix) => toSanitizedMarkdownHtml(prefix));
    let offset = 0;
    withSanitizerBudget(() => {
      for (const [index, prefix] of prefixes.entries()) {
        for (; offset < prefix.length; offset += 24) {
          toStreamingMarkdownParts(prefix.slice(0, offset), {}, "rich-stream-budget");
        }
        expect(streamHtml(prefix, {}, "rich-stream-budget")).toBe(expected[index]);
      }
      expect(sanitizedChars()).toBeLessThan(prefixes.at(-1)!.length * 20);
    });
  });

  it("keeps container prefix reuse for lines that start with inline links", () => {
    const source = "- [Docs](https://example.com/docs)\n\n- second item\n\nParagraph\n\n";
    const split = splitStableStreamingMarkdown(source, "inline-link-prefix");
    expect(split).toEqual(splitStableStreamingMarkdown(source));
    expect(split.boundary).toBeGreaterThan(0);
  });

  it("resolves reference links when a later definition arrives", () => {
    const key = "late-link-reference";
    const prefix =
      "Intro paragraph mentioning [Docs][guide] while text streams.\n\nDetails paragraph.\n\n";
    const first = streamFragment(prefix, {}, key);
    expect(first.querySelector("a")).toBeNull();
    const cached = splitStableStreamingMarkdown(prefix, key);
    expect(cached.boundary).toBeGreaterThan(0);
    expect(cached.boundary).toBe(prefix.length);
    const fragment = streamFragment(`${prefix}[guide]: https://example.com/guide\n\n`, {}, key);
    expect(fragment.querySelector("a")?.getAttribute("href")).toBe("https://example.com/guide");
  });

  it("invalidates streamed prefixes for multiline reference labels", () => {
    const key = "multiline-link-reference";
    const prefix = "See [docs][quick start] while text streams.\n\n";
    const first = streamFragment(prefix, {}, key);
    expect(first.querySelector("a")).toBeNull();
    expect(splitStableStreamingMarkdown(prefix, key).boundary).toBe(prefix.length);
    const partial = `${prefix}[quick\n`;
    expect(splitStableStreamingMarkdown(partial, key).boundary).toBe(prefix.length);
    expect(streamFragment(partial, {}, key).querySelector("a")).toBeNull();
    const completed = `${partial}start]: /docs\n\n`;
    expect(splitStableStreamingMarkdown(completed, key)).toMatchObject({
      boundary: 0,
      requiresWholeReplyParse: true,
    });
    const fragment = streamFragment(completed, {}, key);
    expect(fragment.querySelector("a")?.getAttribute("href")).toBe("/docs");
    expect(fragment.querySelector("a")?.textContent).toBe("docs");
    expect(streamHtml(completed, {}, key)).toBe(streamHtml(completed));
  });

  it("keeps completed prefixes when an inline link label spans chunks", () => {
    const key = "chunked-inline-link-label";
    const prefix = "Long formatted paragraph.\n\n".repeat(30);
    const partial = `${prefix}[Documentation`;
    const split = splitStableStreamingMarkdown(partial, key);
    expect(split.boundary).toBe(prefix.length);
    const first = streamFragment(partial, {}, key);
    expect(first.querySelectorAll("p")).toHaveLength(31);
    const fragment = streamFragment(`${partial}](https://example.com/docs)\n`, {}, key);
    expect(fragment.querySelector('a[href="https://example.com/docs"]')?.textContent).toBe(
      "Documentation",
    );
  });

  it("keeps long streamed markdown formatted with linear sanitizer input", () => {
    const source = Array.from(
      { length: 420 },
      (_, index) =>
        `- [Doc ${index}](https://example.com/${index}) ${"measured streaming paragraph ".repeat(2)}\n\nParagraph ${index} with **bold** text.\n`,
    ).join("\n");
    expect(source.length).toBeGreaterThan(40_000);
    const options = { parseLimit: 140_000 };
    const key = "long-formatted-stream";
    withSanitizerBudget(() => {
      for (let end = 512; end < source.length; end += 512) {
        streamFragment(source.slice(0, end), options, key);
      }
      const fragment = streamFragment(source, options, key);
      expect(fragment.querySelector(".markdown-plain-text-fallback")).toBeNull();
      expect(fragment.querySelectorAll("a")).toHaveLength(420);
      expect(fragment.querySelector("a")?.getAttribute("href")).toBe("https://example.com/0");
      expect(workInputs.directDom.some((chars) => chars > 0)).toBe(true);
      expect(renderWorkChars()).toBeLessThan(source.length * 20);
    });
  });

  it("keeps the measured streaming budget for replies that require whole-reply reference parsing", () => {
    const paragraph = `Paragraph with **bold** and [link](https://example.com/x). ${"detail ".repeat(120)}\n\n`;
    const source = `See [guide][target].\n\n${paragraph.repeat(56)}[target]: https://example.com/guide\n`;
    expect(source.length).toBeGreaterThan(40_000);
    const streamed = streamFragment(
      source,
      { parseLimit: 140_000 },
      "whole-reply-reference-budget",
    );
    expect(streamed.querySelector(".markdown-plain-text-fallback")).not.toBeNull();
    const completed = htmlFragment(toSanitizedMarkdownHtml(source, { parseLimit: 140_000 }));
    expect(completed.querySelector(".markdown-plain-text-fallback")).toBeNull();
    expect(completed.querySelector('a[href="https://example.com/guide"]')).not.toBeNull();
  });

  it("retries a new list item for a reference definition after an unfinished bracket label", () => {
    const key = "list-item-reference-definition";
    const prefix = "See [guide] while streaming.\n\n";
    expect(streamFragment(prefix, {}, key).querySelector("a")).toBeNull();
    expect(splitStableStreamingMarkdown(prefix, key).boundary).toBe(prefix.length);
    const partial = `${prefix}- [unfinished label\n`;
    expect(streamFragment(partial, {}, key).querySelector("a")).toBeNull();
    const completed = `${partial}- [guide]: /docs\n`;
    expect(splitStableStreamingMarkdown(completed, key)).toMatchObject({
      boundary: 0,
      requiresWholeReplyParse: true,
    });
    const fragment = streamFragment(completed, {}, key);
    expect(fragment.querySelector('a[href="/docs"]')?.textContent).toBe("guide");
    expect(streamHtml(completed, {}, key)).toBe(streamHtml(completed));
  });

  it.each(["table", "list"] as const)(
    "bounds repeated live parsing of an unfinished %s above the streaming budget",
    (kind) => {
      const row =
        kind === "table"
          ? `| ${"wide cell ".repeat(70)} | ${"detail ".repeat(35)} |\n`
          : `- ${"unfinished item ".repeat(50)}\n`;
      let source = kind === "table" ? "| Heading | Detail |\n| --- | --- |\n" : "";
      const key = `unfinished-${kind}-budget`;
      workInputs.blockParseLengths.length = 0;
      withSanitizerBudget(() => {
        for (let index = 0; index < 105; index += 1) {
          source += row;
          const previousCalls = workInputs.sanitizer.length;
          const html = streamHtml(source, { parseLimit: 140_000 }, key);
          if (source.length <= 40_000) {
            continue;
          }
          expect(html).toContain("markdown-plain-text-fallback");
          expect(html).not.toContain(kind === "table" ? "<table>" : "<ul>");
          const delta = workInputs.sanitizer.slice(previousCalls);
          expect(delta.length).toBeGreaterThan(0);
          expect(delta.every((entry) => entry.directDom)).toBe(true);
        }
      });
      expect(source.length).toBeGreaterThan(80_000);
      expect(workInputs.blockParseLengths.length).toBeGreaterThan(0);
      expect(Math.max(...workInputs.blockParseLengths)).toBeLessThanOrEqual(40_000);
    },
  );

  it("retires rendered prefixes when display options, locale, or source change", async () => {
    const key = "rendered-prefix-ownership";
    const source = "![Diagram](https://example.com/image.png)\n\n";
    expect(streamFragment(source, {}, key).querySelector("img")).toBeNull();
    expect(
      streamFragment(source, { remoteImages: true }, key).querySelector("img")?.getAttribute("src"),
    ).toBe("https://example.com/image.png");
    i18n.registerTranslation("pt-BR", {
      chat: { externalImage: { notLoaded: "Imagem não carregada", open: "Abrir" } },
    });
    await i18n.setLocale("pt-BR");
    try {
      expect(streamHtml(source, {}, key)).toContain("Imagem não carregada");
      expect(streamHtml("Replacement\n\n", {}, key)).toBe("<p>Replacement</p>\n");
    } finally {
      await i18n.setLocale("en");
    }
  });

  it("relabels earlier file links when later blocks introduce a basename collision", () => {
    const key = "streamed-file-labels";
    const source = "See src/one/index.ts.\n\n";
    toStreamingMarkdownParts(source, { fileLinks: true }, key);
    const fragment = streamFragment(
      `${source}Also src/two/index.ts.\n\n`,
      { fileLinks: true },
      key,
    );
    expect(
      [...fragment.querySelectorAll(".markdown-file-link")].map((link) => link.textContent),
    ).toEqual(["one/index.ts", "two/index.ts"]);
  });

  it("keeps tab-indented list fences incomplete until their closer arrives", () => {
    const fragment = streamFragment("- item\n\n\t~~~mermaid\n\tgraph TD;\n", {}, "tab-list-fence");
    expect(fragment.querySelector(".markdown-mermaid")).toBeNull();
    expect(fragment.querySelector("li code")?.textContent).toBe("graph TD;\n");
  });

  it.each([
    ["1. ", "  ## Heading"],
    ["  1. ", "  ## Heading"],
    ["  - ", "  ---"],
    ["1. ", "## Heading"],
  ])("resumes formatting after an oversized list opened by %j closes at %j", (marker, closer) => {
    const list = `${marker}${"word ".repeat(12)}\n`.repeat(800);
    const source = `${list}${closer}\n**bold**\n`;
    expect(splitStableStreamingMarkdown(source).boundary).toBeGreaterThanOrEqual(list.length);
  });

  it("keeps the formatted prefix when an update would reparse more than the old ceiling", () => {
    const key = "full-reparse-ceiling";
    const options = { parseLimit: 140_000 };
    const prefix = `> quote\n\n${`${"**word** ".repeat(500)}\n\n`.repeat(10)}`;
    const [formatted] = toStreamingMarkdownParts(prefix, options, key);
    expect(formatted).toContain("<strong>word</strong>");

    withSanitizerBudget(() => {
      const [stable, tail] = toStreamingMarkdownParts(`${prefix}- item\n\n## Next\n\n`, options, key);
      expect(stable).toBe(formatted);
      expect(htmlFragment(tail).querySelector("li")?.textContent?.trim()).toBe("item");
      expect(renderWorkChars()).toBeLessThan(5_000);
    });
  });

  it.each(["  $$x^2$$", "  \\[x^2\\]"])("keeps %j inside its list item", (math) => {
    const source = `- item\n\n${math}\n`;

    expect(splitStableStreamingMarkdown(source).boundary).toBe(0);
    expect(streamFragment(source).querySelector("li openclaw-markdown-math")).not.toBeNull();
  });

  it("keeps tab-indented fence content inside its list item", () => {
    const source = "- ```\n\t[ref]: https://example.com\n\t```\n\nDone.\n";
    expect(splitStableStreamingMarkdown(source).requiresWholeReplyParse).toBe(false);
  });

  it("revisits reference links when a completed disclosure defines their target", () => {
    const key = "disclosure-reference";
    const source = "See [x]\n\n";
    toStreamingMarkdownParts(source, {}, key);
    const fragment = streamFragment(
      `${source}<details>\n<summary>More</summary>\n\n[x]: https://example.com\n\n</details>\n\n`,
      {},
      key,
    );
    expect(fragment.querySelector("p a")?.getAttribute("href")).toBe("https://example.com");
  });

  it("keeps lists joined when progress rendering removes their HTML separator", () => {
    const source = "- one\n\n<script>hidden</script>\n\n- two\n";
    for (const chunkSize of [1, 7, 24]) {
      const key = `progress-list-separator-${chunkSize}`;
      for (let end = chunkSize; end < source.length; end += chunkSize) {
        toStreamingMarkdownParts(source.slice(0, end), { progressBars: true }, key);
      }
      expect(streamHtml(source, { progressBars: true }, key)).toBe(
        "<ul>\n<li>\n<p>one</p>\n</li>\n<li>\n<p>two</p>\n</li>\n</ul>\n",
      );
    }
  });

  it.each(["completed disclosure", "literal container"])(
    "does not rescan a %s on append",
    (kind) => {
      let prefix = "<details><summary>Done</summary></details>\n\n";
      const disclosure = kind === "completed disclosure";
      const prefixes = Array.from({ length: 48 }, (_, index) => {
        prefix += `${String(index).padStart(3, "0")} ${"streaming markdown ".repeat(30)}\n`;
        return disclosure ? prefix : `<details>\n> <!--\n> ${"literal ".repeat((index + 1) * 30)}`;
      });
      const scanner = vi.spyOn(
        markdownDetails,
        disclosure ? "scanMarkdownDisclosureLine" : "findMarkdownRawHtmlRanges",
      );
      onTestFinished(() => scanner.mockRestore());
      const render = (value: string, key?: string) =>
        disclosure ? splitStableStreamingMarkdown(value, key) : streamHtml(value, {}, key);
      const full = prefixes.map((value) => render(value));
      expect(scanner).toHaveBeenCalledTimes(prefixes.length);
      scanner.mockClear();
      expect(prefixes.map((value) => render(value, `${kind}-scan-regression`))).toEqual(full);
      expect(scanner).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps chunked-prefix splits identical to full splits", () => {
    const completedContainers = [
      "# Heading\n",
      "---\n",
      "> quote\n",
      "> ~~~\n> code\n> ~~~\n> after\n",
      "> ~~~\n> code\n> ~~~\n> after\n\nFollowing\n",
      "```\ncode\n```\n",
      "<details><summary>More</summary>body</details>\n",
      "+ next\n",
      "2. next\n",
      "\nParagraph\n",
      "▀▀▀▀\n▄▄▄▄\n",
    ].map((suffix) => `1. one\n\n   continuation\n${suffix}`);
    const cases = [
      ...completedContainers,
      "See [docs][quick start]\n\n[quick\nstart]: /docs\n\n",
      "See [docs][quick\nstart]\n\n[quick\nstart]: /docs\n\n",
      "## Result\n\nA paragraph with `inline code`.\n\n<details>\n<summary>Logs</summary>\n\n```ts\nconst value = 1;\n```\n\nMore **text**\n\n</details>",
      "- first\n\n  continuation\n\n# Done\n\n- next\n\n+ changed marker\n\nAfter\n\n",
      "1. one\n\n    - nested\n\n        code\n\n# Done\n\nAfter\n\n",
      "- before\n\n~~~\n- ~~~\n*literal\n~~~\n\nAfter\n\n",
      "- [x] Safe\n\nDone\n\n- [evil](javascript:alert(1))\n\n<script>alert(1)</script>\n\nAfter\n\n",
      "- one\n\n  - nested\n\n[Docs][ref\\]]\n\n[ref\\]]: /docs",
      "`` multiline\n<details> remains code\n``\n\n<details>\n<summary>Real</summary>",
      "- item\n\n    <details>\n    <summary>Logs</summary>\n\n    still inside",
      "Intro\n\n    code\n\n    continuation\n\nAfter\n\n",
      "> First quote\n\n> Second quote\n\nAfter\n\n",
      "1. item\n\n    <details>\n    <summary>Logs</summary>\n\n    still inside",
      ...[
        "> <!--\n> **literal",
        "- item\n\n  <pre>\n  **literal\n\n  **still literal",
        "> - item\n>\n>   <!--\n>   **literal",
        "10. item\n\n    <pre>\n    **literal",
        "-\t<pre>\n\t**literal",
      ].map(
        (raw) =>
          `<details>\n<summary>X</summary>\n\n${raw}\n\n</details>\n\n**outside\n\n<details>\n<summary>Next`,
      ),
      "<details>\r\n> <!--\r\n> **literal\r\n\r\n</details>\r\n\r\n**outside",
      ...["<!--\n</details>\n-->", "<pre>\n</details>\n</pre>", "<!doctype\n</details>\n>"].flatMap(
        (raw) =>
          [
            `<details>\n<summary>X</summary>\n\n<div>\n${raw}\n</div>\n\nStill inside\n</details>\n\nFollowing`,
            `${raw.replace("</details>", "<details>")}\n\n<details><summary>Next</summary>body`,
          ].concat(
            ["**", "`"].map(
              (delimiter) =>
                `<details>\n<summary>X</summary>\n\n${raw.replace("</details>", `${delimiter}literal`)}\n${delimiter}outside`,
            ),
          ),
      ),
    ];
    for (const [caseIndex, markdown] of cases.entries()) {
      for (const chunkSize of [1, 7, 64]) {
        for (let end = chunkSize; end <= markdown.length + chunkSize; end += chunkSize) {
          const prefix = markdown.slice(0, Math.min(end, markdown.length));
          const key = `${caseIndex}-${chunkSize}`;
          expect(splitStableStreamingMarkdown(prefix, `split-parity-${key}`)).toEqual(
            splitStableStreamingMarkdown(prefix),
          );
          expect(streamHtml(prefix, {}, `html-parity-${key}`)).toBe(streamHtml(prefix));
          if (end >= markdown.length) {
            if (caseIndex < completedContainers.length) {
              expect(streamHtml(prefix, {}, `html-parity-${key}`)).toBe(
                toSanitizedMarkdownHtml(markdown),
              );
            }
            break;
          }
        }
      }
    }
  });

  it("keeps streaming indented source literal", () => {
    const fragment = streamFragment("Intro\n\n    a\n\n    b");
    expect(fragment.querySelectorAll("pre code")).toHaveLength(1);
    expect(fragment.querySelector("pre code")?.textContent).toBe("a\n\nb\n");
  });

  it("normalizes an appended CRLF boundary without rescanning the prefix", () => {
    const key = "incremental-line-ending-normalization";
    const expected = streamHtml("before\r\nafter");
    const normalize = vi.spyOn(markdownText, "normalizeMarkdownLineBreaks");
    onTestFinished(() => normalize.mockRestore());
    toStreamingMarkdownParts("before\r", {}, key);
    normalize.mockClear();

    expect(streamHtml("before\r\nafter", {}, key)).toBe(expected);
    expect(normalize).toHaveBeenCalledWith("\nafter");
    expect(normalize).not.toHaveBeenCalledWith("before\r\nafter");
  });

  it("preserves incremental parity when streamed text grows beyond the truncation cap", () => {
    const text = Array.from(
      { length: 210 },
      (_, index) => `${String(index).padStart(3, "0")} ${"streamed markdown ".repeat(55)}\n`,
    ).join("");

    for (const end of [139_500, 140_050, 141_000, text.length]) {
      const prefix = text.slice(0, end);

      expect(streamHtml(prefix, {}, "truncated-stream-parity")).toBe(streamHtml(prefix));
    }
  });

  it("marks a completed transcript-role header in the streaming tail", () => {
    const html = streamHtml("user[Thu 2026-07-02] question", {
      assistantTranscriptRoleHeaders: true,
    });

    expect(html).toContain('class="assistant-transcript-role"');
  });

  it.each([
    ["en", "… truncated", "showing first 140000"],
    ["pt-BR", "… truncado", "exibindo os primeiros 140000"],
  ] as const)("localizes oversized block-art truncation: %s", async (locale, notice, limit) => {
    i18n.registerTranslation("pt-BR", {
      chat: {
        markdown: {
          truncated: "… truncado ({total} caracteres, exibindo os primeiros {shown}).",
        },
      },
    });
    await i18n.setLocale(locale);
    try {
      const blockArt = Array.from({ length: 20_000 }, () => "  ▀▀▀▀  ").join("\n");
      const fragment = streamFragment(blockArt);
      const code = fragment.querySelector("pre code.markdown-block-art");
      expect(code?.textContent).toContain(notice);
      expect(code?.textContent).toContain(limit);
      expect(code?.textContent?.length).toBeLessThan(blockArt.length);
      expect(fragment.textContent).toContain(notice);
      expect(fragment.textContent).toContain(limit);
    } finally {
      await i18n.setLocale("en");
    }
  });
});

it("checks appended file paths for shared basenames without comparing every pair", () => {
  const paths = (prefix: string) =>
    Array.from({ length: 2_000 }, (_, index) => `src/${prefix}/file-${index}.ts`);
  const previous = new Set(paths("old"));
  const search = vi.spyOn(String.prototype, "search");
  const split = vi.spyOn(String.prototype, "split");
  onTestFinished(() => {
    search.mockRestore();
    split.mockRestore();
  });
  const appended = paths("old").map((path) => path.replace("file-", "new-"));
  expect(hasFileLabelCollision(previous, appended)).toBe(false);
  expect(search.mock.calls.length + split.mock.calls.length).toBeLessThanOrEqual(4_000);
  expect(hasFileLabelCollision(previous, ["src/new/file-7.ts"])).toBe(true);
  expect(hasFileLabelCollision(previous, ["src/old/file-7.ts"])).toBe(false);
  expect(hasFileLabelCollision(new Set(["a/x.ts", "b/x.ts"]), ["a/x.ts"])).toBe(true);
});

describe("community LaTeX streaming regressions", () => {
  it("keeps fenced code after an unmatched display-math opener", () => {
    const partial = "Opening delimiter example:\n\n$$\n\n";
    const code = "DO $$\nBEGIN\n  SELECT 1;\nEND $$;";
    const completed = partial + "```postgresql\n" + code + "\n```\n\nEnd example.";
    const key = "fence-after-unmatched-math";
    toStreamingMarkdownParts(partial, {}, key);

    const html = toStreamingMarkdownParts(completed, {}, key).join("");
    expect(htmlFragment(html).querySelector("pre code")?.textContent?.trim()).toBe(code);
  });

  it("rescans a backslash that becomes a display opener on the next chunk", () => {
    const partial = "before\n\n\\";
    const completed = partial + "[\nx^2\n\n+ y^2\n\\]";
    const key = "split-bracket-display-opener";
    toStreamingMarkdownParts(partial, {}, key);

    const html = toStreamingMarkdownParts(completed, {}, key).join("");
    expect(html).toBe(toStreamingMarkdownParts(completed).join(""));
    expect(
      htmlFragment(html).querySelectorAll('openclaw-markdown-math[data-display="true"]'),
    ).toHaveLength(1);
  });

  it.each([
    "before\n\n$$\nx^2\n\n+ y^2\n$$\n\nafter",
    "before\n\n\\[\nx^2\n\n+ y^2\n\\]\n\nafter",
    "before\n\n`\\(literal\\)` and \\(y^2\\).",
    "before\n\n$$x^2$$ and text",
    "before\n\n\\[x^2\\] and text",
    "before\n\n$$x\\$$ still open\n\n+ y\n$$",
    "before\n\n$$\nx^2\n> $$\n\n+ y\n$$",
  ])("keeps keyed and unkeyed math HTML equal at every chunk: %j", (source) => {
    for (const chunkSize of [1, 7]) {
      const key = `math-chunks:${source}:${chunkSize}`;
      for (let end = chunkSize; end < source.length + chunkSize; end += chunkSize) {
        const prefix = source.slice(0, end);
        expect(toStreamingMarkdownParts(prefix, {}, key).join("")).toBe(
          toStreamingMarkdownParts(prefix).join(""),
        );
      }
    }
  });

  it("keeps parser-rejected distant closers in the reparsed math suffix", () => {
    const partial = "before\n\n$$\nx" + " ".repeat(4096) + "$$\n\n";
    const completed = partial + "+ y\n$$";
    const key = "distant-display-closer";
    toStreamingMarkdownParts(partial, {}, key);
    expect(toStreamingMarkdownParts(completed, {}, key).join("")).toBe(
      toStreamingMarkdownParts(completed).join(""),
    );
  });

  it("retires rejected math tails after the bounded search", () => {
    const source = "\\[\n" + "ordinary line\n\n".repeat(600);
    const key = "expired-math-tail";
    splitStableStreamingMarkdown(source.slice(0, 2000), key);
    const split = splitStableStreamingMarkdown(source, key);
    expect(split.boundary).toBeGreaterThan(4096);
    expect(split.tailRepairStart).not.toBeNull();
  });

  it("keeps bounded multiline math equal across keyed chunks", () => {
    const source = "before\n\n\\[\n" + "x\n".repeat(2050) + "\\]\n\nafter";
    const key = "bounded-multiline-display";
    for (let end = 512; end < source.length + 512; end += 512) {
      const prefix = source.slice(0, end);
      expect(toStreamingMarkdownParts(prefix, {}, key).join("")).toBe(
        toStreamingMarkdownParts(prefix).join(""),
      );
    }
  });

  it("does not close streaming display math on an escaped delimiter", () => {
    const source = "$$x\\$$ still open";
    const split = splitStableStreamingMarkdown(source);
    expect(split.tailRepairStart).toBeNull();
  });

  it("does not cache past an incomplete inline-math line", () => {
    const partial = "before\n\nexplanation \\(x";
    const completed = `${partial}\\)`;
    const key = "partial-inline-math-line";

    splitStableStreamingMarkdown(partial, key);
    expect(toStreamingMarkdownParts(completed, {}, key).join("")).toBe(
      toStreamingMarkdownParts(completed).join(""),
    );
  });
});

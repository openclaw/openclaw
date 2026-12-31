import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../i18n/index.ts";
import { markdownContentHtml } from "../lib/markdown-content.ts";
import { MarkdownDomReconciler } from "../lib/markdown-dom-reconciler.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import * as markdownDetails from "./markdown-details.ts";
import { toStreamingMarkdownDomParts } from "./markdown-live.ts";
import { splitStableStreamingMarkdown } from "./markdown-streaming.ts";
import * as markdownText from "./markdown-text.ts";
import * as markdownTokens from "./markdown-tokens.ts";
import { htmlFragment, toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";

const sanitizedInputLengths = vi.hoisted(() => {
  vi.resetModules();
  const lengths: number[] = [];
  return lengths;
});

const streamHtml = (...args: Parameters<typeof toStreamingMarkdownParts>) =>
  toStreamingMarkdownParts(...args).join("");
const streamFragment = (...args: Parameters<typeof toStreamingMarkdownParts>) =>
  htmlFragment(streamHtml(...args));
const sanitizedChars = (start = 0) =>
  sanitizedInputLengths.slice(start).reduce((total, length) => total + length, 0);

function withSanitizerBudget(run: () => void) {
  sanitizedInputLengths.length = 0;
  try {
    run();
    expect(sanitizedInputLengths.length).toBeGreaterThan(0);
  } finally {
    sanitizedInputLengths.length = 0;
  }
}

vi.mock(import("dompurify"), async (importOriginal) => {
  const actual = await importOriginal();
  const createDOMPurify = (...factoryArgs: Parameters<typeof actual.default>) => {
    const purifier = actual.default(...factoryArgs);
    const sanitize = purifier.sanitize.bind(purifier);
    vi.spyOn(purifier, "sanitize").mockImplementation((...args) => {
      const [input] = args;
      sanitizedInputLengths.push(typeof input === "string" ? input.length : 0);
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
  it.each([false, true])(
    "keeps open tables identical to fresh renders (progress: %s)",
    (progressBars) => {
      const options = { progressBars, sessionLinks: true, tableInteractions: "enabled" } as const;
      const header = "| Key | Value | More |\n| :--- | ---: | :---: |\n";
      const rows =
        "| a\\|b | **bold** | `c` |\n| agent:main:demo | [go](https://example.org) | 2 |\n";
      const table = header + rows + "| x | \\(x^2\\) | ok |\n";
      const key = `table-parity-${progressBars}`;
      const target = document.createElement("div");
      const reconciler = new MarkdownDomReconciler(target);
      onTestFinished(() => reconciler.dispose());
      const check = (source: string) => {
        const parts = toStreamingMarkdownDomParts(source, options, key);
        const expected = streamHtml(source, options);
        expect(parts.map(markdownContentHtml).join(""), source).toBe(expected);
        if (reconciler.canPreview(key, source)) {
          reconciler.preview(source);
        }
        reconciler.update(key, source, parts);
        expect(target.innerHTML.replaceAll("<!---->", ""), source).toBe(expected);
      };
      for (let end = header.length; end <= table.length; end++) {
        check(table.slice(0, end));
      }
      for (const suffix of [
        "| next | `yes` | \\(y\\) |\n| active",
        "\nParagraph\n\n```text\ncode\n```\n\n" + header + rows,
        "~~~\ncode",
        "[^note]: definition",
        "| <img src=x onerror=alert(1)> | bad | end |",
      ]) {
        check(table + suffix);
      }
      check(table.replace("bold", "edited"));
      check(header + rows);
      check(header + rows + "| new | row | here |\n");
      reconciler.update(key, table, [toSanitizedMarkdownHtml(table, options), ""]);
      expect(target.innerHTML.replaceAll("<!---->", "")).toBe(
        toSanitizedMarkdownHtml(table, options),
      );
    },
  );

  it("renders and canonicalizes only appended rows in interleaved streams", () => {
    const target = document.createElement("div");
    const reconciler = new MarkdownDomReconciler(target);
    const render = vi.spyOn(markdownTokens, "renderMarkdownTokens");
    const serialize = vi.spyOn(Element.prototype, "outerHTML", "get");
    onTestFinished(() => {
      render.mockRestore();
      serialize.mockRestore();
      reconciler.dispose();
    });
    const key = "table-row-work";
    let source = "A | B\n--- | ---\n";
    const append = (index: number) => {
      source += `| **row${index}** | \`value\` |\n`;
      reconciler.update(key, source, toStreamingMarkdownDomParts(source, {}, key));
    };
    append(0);
    const first = target.querySelector("tbody tr")!;
    expect(first.textContent).toContain("row0");
    for (let index = 1; index <= 104; index++) {
      streamHtml("| A |\n| --- |\n| other |\n", {}, "table-other");
      render.mockClear();
      serialize.mockClear();
      append(index);
      const cells = render.mock.calls.flatMap(([tokens]) =>
        tokens.filter((token) => token.type === "td_open"),
      );
      expect(cells).toHaveLength(2);
      expect(
        serialize.mock.contexts.filter(
          (node) => node instanceof HTMLTableCellElement && node.localName === "td",
        ),
      ).toHaveLength(2);
    }
    expect(target.querySelector("tbody tr")).toBe(first);
    expect(target.innerHTML.replaceAll("<!---->", "")).toBe(toSanitizedMarkdownHtml(source));
  });

  it("charges table math once across rows and a growing final cell", () => {
    const prefix = "\\(a\\)\n\n".repeat(198);
    const key = "table-math";
    let source = prefix + "| \\(head\\) |\n| --- |\n| \\(first\\) |\n";
    for (const delta of ["", "| \\(second\\)", " |\n", "| \\(third\\) |"]) {
      source += delta;
      expect(streamHtml(source, {}, key)).toBe(streamHtml(source));
    }
  });

  it("renders completed paragraphs with linear sanitizer input", () => {
    let source = "";
    withSanitizerBudget(() => {
      for (let index = 0; index < 40; index++) {
        const paragraph = `Stable paragraph ${index} has **formatted** text.\n\n`;
        source += paragraph;
        const previousCalls = sanitizedInputLengths.length;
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

describe("streaming open fenced code blocks", () => {
  it.each([
    { name: "interactive", options: { codeBlockInteraction: "interactive" as const } },
    { name: "wrap", options: { codeBlockInteraction: "wrap" as const } },
    { name: "plain", options: { codeBlockChrome: "none" as const } },
  ])(
    "matches full-render DOM at every chunk and reuses the code text node ($name)",
    ({ options }) => {
      const chunks = [
        "Intro paragraph.\n\n```ts\n",
        "export function sum(a: number, b: number) {\n",
        "  const total = a + b;\n",
        "  if (total < 0) return 0;\n",
        "  const doubled = total * 2;\n",
        "  const label = `sum=${doubled}`;\n",
        "  const items = [a, b, total];\n",
        "  const prefix = items.join(",
        ");\n",
        "  const suffix = `<${prefix}>`;\n",
        "  console.log(label, ",
        "suffix);\n",
        "  return doubled;\n",
        "}\n",
        "```\n\nDone.",
      ];
      const streamKey = `fence-parity-${options.codeBlockInteraction ?? options.codeBlockChrome}`;
      const incHost = document.createElement("div");
      const refHost = document.createElement("div");
      const inc = new MarkdownDomReconciler(incHost);
      const ref = new MarkdownDomReconciler(refHost);
      let source = "";
      let trackedCode: Element | null = null;
      let trackedText: Text | null = null;
      let preservedSteps = 0;
      try {
        for (let i = 0; i < chunks.length; i++) {
          source += chunks[i]!;
          const parts = toStreamingMarkdownDomParts(source, options, streamKey);
          inc.update(streamKey, source, parts);
          const unkeyed = toStreamingMarkdownDomParts(source, options);
          ref.update(`ref-${i}`, source, unkeyed);
          expect(incHost.innerHTML.replaceAll("<!---->", "")).toBe(
            refHost.innerHTML.replaceAll("<!---->", ""),
          );
          const code = incHost.querySelector("code");
          const text = Array.from(code?.childNodes ?? []).find(
            (node): node is Text => node instanceof Text,
          );
          if (i >= 8 && i <= 11 && trackedCode && trackedText) {
            expect(code).toBe(trackedCode);
            expect(text).toBe(trackedText);
            preservedSteps++;
          }
          if (i === 7 && code && text instanceof Text) {
            trackedCode = code;
            trackedText = text;
          }
        }
        expect(preservedSteps).toBeGreaterThanOrEqual(3);
      } finally {
        inc.dispose();
        ref.dispose();
      }
    },
  );

  it("isolates interleaved fenced streams and toggles long-block class past 300 lines", () => {
    const options = { codeBlockInteraction: "interactive" as const };
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    const recA = new MarkdownDomReconciler(hostA);
    const recB = new MarkdownDomReconciler(hostB);
    try {
      let srcA = "```ts\n";
      let srcB = "```py\n";
      for (let line = 1; line <= 305; line++) {
        srcA += `const row${line} = ${line};\n`;
        if (line % 50 === 0 || line === 301) {
          srcB += `val_${line} = ${line}\n`;
          recB.update("stream-b", srcB, toStreamingMarkdownDomParts(srcB, options, "stream-b"));
        }
        if (line === 1 || line === 10 || line === 299 || line === 301 || line === 305) {
          recA.update("stream-a", srcA, toStreamingMarkdownDomParts(srcA, options, "stream-a"));
        }
      }
      const refAHost = document.createElement("div");
      const refBHost = document.createElement("div");
      const refA = new MarkdownDomReconciler(refAHost);
      const refB = new MarkdownDomReconciler(refBHost);
      try {
        refA.update("ref-a", srcA, toStreamingMarkdownDomParts(srcA, options));
        refB.update("ref-b", srcB, toStreamingMarkdownDomParts(srcB, options));
        expect(hostA.innerHTML).toBe(refAHost.innerHTML);
        expect(hostB.innerHTML).toBe(refBHost.innerHTML);
        expect(hostA.querySelector(".code-block-wrapper--long")).not.toBeNull();
        expect(hostB.querySelector(".code-block-wrapper--long")).toBeNull();
      } finally {
        refA.dispose();
        refB.dispose();
      }
    } finally {
      recA.dispose();
      recB.dispose();
    }
  });

  it("falls back when a fence closes and opens another fence with a link reference definition", () => {
    const options = { codeBlockInteraction: "interactive" as const };
    const host = document.createElement("div");
    const refHost = document.createElement("div");
    const rec = new MarkdownDomReconciler(host);
    const ref = new MarkdownDomReconciler(refHost);
    try {
      const first = "```ts\na\n";
      const second = first + "```\n\n[x]: /url\n\n```py\nb";
      rec.update(
        "refdef-fence",
        first,
        toStreamingMarkdownDomParts(first, options, "refdef-fence"),
      );
      rec.update(
        "refdef-fence",
        second,
        toStreamingMarkdownDomParts(second, options, "refdef-fence"),
      );
      ref.update("refdef-ref", second, toStreamingMarkdownDomParts(second, options));
      expect(host.innerHTML.replaceAll("<!---->", "")).toBe(
        refHost.innerHTML.replaceAll("<!---->", ""),
      );
      expect(host.querySelectorAll("pre code")).toHaveLength(2);
    } finally {
      rec.dispose();
      ref.dispose();
    }
  });

  it("preserves interaction classes across the 300-line threshold and skips token rendering on steady appends", () => {
    const options = { codeBlockInteraction: "interactive" as const };
    const host = document.createElement("div");
    const rec = new MarkdownDomReconciler(host);
    try {
      let source =
        "```ts\n" + Array.from({ length: 299 }, (_, i) => `const v${i} = ${i};\n`).join("");
      rec.update(
        "long-preserve",
        source,
        toStreamingMarkdownDomParts(source, options, "long-preserve"),
      );
      const wrapper = host.querySelector(".code-block-wrapper")!;
      wrapper.classList.add("is-expanded", "is-wrapped");
      const tokenSpy = vi.spyOn(markdownTokens, "renderMarkdownTokens");
      try {
        for (let step = 0; step < 5; step++) {
          source += `const extra${step} = ${step};\n`;
          rec.update(
            "long-preserve",
            source,
            toStreamingMarkdownDomParts(source, options, "long-preserve"),
          );
        }
        expect(tokenSpy).not.toHaveBeenCalled();
      } finally {
        tokenSpy.mockRestore();
      }
      expect(wrapper.classList.contains("code-block-wrapper--long")).toBe(true);
      expect(wrapper.classList.contains("is-expanded")).toBe(true);
      expect(wrapper.classList.contains("is-wrapped")).toBe(true);
    } finally {
      rec.dispose();
    }
  });

  it("keeps tab-indented literal code blocks intact across resumed scans", () => {
    const first = "\ta\n\n\t```ts\n\tb\n";
    const second = first + "\tc\n";
    const keyed1 = toStreamingMarkdownDomParts(first, {}, "tab-literal");
    const keyed2 = toStreamingMarkdownDomParts(second, {}, "tab-literal");
    const unkeyed2 = toStreamingMarkdownDomParts(second, {});
    expect(keyed1.map(markdownContentHtml).join("")).toBe(
      toStreamingMarkdownDomParts(first, {}).map(markdownContentHtml).join(""),
    );
    expect(keyed2.map(markdownContentHtml).join("")).toBe(
      unkeyed2.map(markdownContentHtml).join(""),
    );
  });

  it.each([
    ["backtick", "```ts\nconst x = 1;\n  ``", "`\n\nDone."],
    ["tilde", "~~~ts\nconst x = 1;\n  ~~", "~\n\nDone."],
  ] as const)(
    "closes an indented partial %s fence split across chunks without leaking prose into code or Copy",
    (label, firstChunk, secondChunk) => {
      const key = `fence-indented-close-${label}`;
      const options = { codeBlockInteraction: "interactive" as const };
      const full = firstChunk + secondChunk;
      const container = document.createElement("div");
      const reconciler = new MarkdownDomReconciler(container);
      const fresh = document.createElement("div");
      const freshReconciler = new MarkdownDomReconciler(fresh);
      try {
        for (const chunk of [firstChunk, full]) {
          reconciler.update(key, chunk, toStreamingMarkdownDomParts(chunk, options, key));
        }
        freshReconciler.update(`${key}-fresh`, full, toStreamingMarkdownDomParts(full, options));
        expect(container.innerHTML.replace(/<!--.*?-->/g, "")).toBe(
          fresh.innerHTML.replace(/<!--.*?-->/g, ""),
        );
        expect(container.querySelector("code")?.textContent).toBe("const x = 1;\n");
        expect(container.querySelector("p")?.textContent).toBe("Done.");
        const copyBtn = container.querySelector<HTMLButtonElement>(".code-block-copy");
        expect(copyBtn?.dataset.code).toBe(
          fresh.querySelector<HTMLButtonElement>(".code-block-copy")?.dataset.code,
        );
      } finally {
        reconciler.dispose();
        freshReconciler.dispose();
      }
    },
  );
});

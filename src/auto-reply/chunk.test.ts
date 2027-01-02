import { describe, expect, it, vi } from "vitest";
import * as breakpoints from "../../packages/markdown-core/src/text-breakpoints.js";
import * as codeRegions from "../shared/text/code-regions.js";
import { hasBalancedFences } from "../test-utils/chunk-test-helpers.js";
import {
  chunkByNewline,
  chunkByParagraph,
  chunkMarkdownText,
  chunkMarkdownTextWithMode,
  chunkText,
  chunkTextWithMode,
  resolveChunkMode,
  resolveTextChunkLimit,
} from "./chunk.js";

function expectFencesBalanced(chunks: string[], limit = Infinity) {
  for (const chunk of chunks) {
    expect(hasBalancedFences(chunk)).toBe(true);
    expect(chunk.length).toBeLessThanOrEqual(limit);
  }
}

type ChunkCase = [text: string, limit: number, expected: string[]];

function runChunkCases(chunker: (text: string, limit: number) => string[], cases: ChunkCase[]) {
  it.each(cases)("chunks %j at %i", (text, limit, expected) => {
    expect(chunker(text, limit)).toEqual(expected);
  });
}

function expectNoEmptyFencedChunks(chunks: string[]) {
  for (const chunk of chunks) {
    const nonFenceLines = chunk
      .split("\n")
      .filter((line) => !/^( {0,3})(`{3,}|~{3,})(.*)$/.test(line));
    expect(nonFenceLines.join("\n").trim()).not.toBe("");
  }
}

const parentheticalCases: ChunkCase[] = [
  ["Heads up now (Though now I'm curious)ok", 35, ["Heads up now", "(Though now I'm curious)ok"]],
  ["Hello (outer (inner) end) world", 26, ["Hello (outer (inner) end)", "world"]],
  ["Hello) world (ok)", 12, ["Hello)", "world (ok)"]],
];

const newlineModeFence =
  "```python\ndef my_function():\n    x = 1\n\n    y = 2\n    return x + y\n```";

describe("chunkText", () => {
  const multiline = "Line one\n\nLine two\n\nLine three";
  runChunkCases(chunkText, [
    [multiline, 1600, [multiline]],
    [
      "paragraph one line\n\nparagraph two starts here and continues",
      40,
      ["paragraph one line", "paragraph two starts here and continues"],
    ],
    ...parentheticalCases,
    ["\na bcd", 5, ["\na", "bcd"]],
    ["ab\u00a0cdef", 5, ["ab", "cdef"]],
  ]);
});

it("skips code scans only when fitting paragraphs need no trimming", () => {
  using scans = vi.spyOn(codeRegions, "findCodeRegions");
  const text = "intro\n\n```\nx\n\ny\n```\n\ntail";
  expect(chunkByParagraph(text, text.length)).toEqual([text]);
  expect(scans).not.toHaveBeenCalled();

  const padded = "intro  \n\n```\nx  \n\ny\n```\n\ntail";
  expect(chunkByParagraph(padded, padded.length)).toEqual(["intro\n\n```\nx  \n\ny\n```\n\ntail"]);
  expect(scans).toHaveBeenCalledTimes(1);
  expect(chunkByParagraph("\n\nlead", 30)).toEqual(["lead"]);
  expect(chunkByParagraph("lead\n\ntail ", 30)).toEqual(["lead\n\ntail"]);
});

it("chunkByParagraph leaves oversized indented code intact for a render-aware chunker", () => {
  const text = `    ${"A".repeat(128)}\n\n    ${"B".repeat(128)}`;
  expect(chunkByParagraph(text, 256, { splitLongParagraphs: false })).toEqual([text]);
});

describe("chunkByParagraph Unicode separators", () => {
  runChunkCases(chunkByParagraph, [
    ["one\u2029two starts here", 16, ["one", "two starts here"]],
    ["one line\u2028still same paragraph", 50, ["one line\nstill same paragraph"]],
    ["one line\u2028\u2029two starts here", 20, ["one line", "two starts here"]],
    ...["\u2028", "\u2029"].map<ChunkCase>((s) => [`first\r${s}second`, 4000, ["first\n\nsecond"]]),
    ["alpha\u0600 \u2029beta", 100, ["alpha\u0600 \n\nbeta"]],
  ]);
});

describe("resolveTextChunkLimit", () => {
  const telegram = { channels: { telegram: { textChunkLimit: 1234 } } };
  const retired = { channels: { webchat: { textChunkLimit: 16000 } } };
  const accounts = {
    channels: {
      telegram: {
        textChunkLimit: 2000,
        accounts: { default: { textChunkLimit: 1234 }, primary: { textChunkLimit: 777 } },
      },
    },
  };
  it.each([
    ["default", undefined, "telegram", undefined, undefined, 4000],
    ["fallback override", undefined, "discord", undefined, { fallbackLimit: 2000 }, 2000],
    ["provider override", telegram, "telegram", undefined, undefined, 1234],
    ["unmatched provider", telegram, "whatsapp", undefined, undefined, 4000],
    ["account override", accounts, "telegram", "primary", undefined, 777],
    ["default account", accounts, "telegram", "default", undefined, 1234],
    ["retired webchat config", retired, "webchat", undefined, undefined, 4000],
  ] as const)("resolves %s limit", (_name, cfg, provider, accountId, options, expected) => {
    expect(resolveTextChunkLimit(cfg as never, provider, accountId, options)).toBe(expected);
  });
});

describe("chunkMarkdownText", () => {
  it("checks protected spans only in windows that can reach them", () => {
    using scans = vi.spyOn(breakpoints, "scanParenAwareBreakpoints");
    expect(chunkMarkdownText("12345678\n~~~\nx\n~~~\nnext two\nlast", 9)).toEqual([
      "12345678",
      "~~~\nx\n~~~",
      "next two",
      "last",
    ]);
    expect(scans.mock.calls.map((call) => Boolean(call[3]))).toEqual([false, true, false]);
  });

  it.each([
    ["prefix ", "[the named link](https://example.test)"],
    ["prefix", "[the named link](https://example.test)"],
    ["", "[the named link](https://example.test)"],
    ["prefix ", "[a [nested] label](https://example.test/a_(b))"],
    ["prefix ", String.raw`[a \] label](https://example.test "a title")`],
  ])("keeps fitting links intact after %j: %s", (prefix, link) => {
    const limit = link.length;
    const text = `${prefix}${link} trailing words beyond the limit`;
    for (const mode of ["length", "newline"] as const) {
      const chunks = chunkMarkdownTextWithMode(text, limit, mode);
      expect(chunks).toEqual([
        ...(prefix ? [prefix.trimEnd()] : []),
        link,
        "trailing words beyond the limit",
      ]);
      expect(chunks.every((chunk) => chunk.length <= limit)).toBe(true);
    }
  });

  it("keeps the hard limit for oversized links and treats code links literally", () => {
    const link = `[label](${"x".repeat(60)})`;
    const chunks = chunkMarkdownText(link, 20);
    expect(chunks.every((chunk) => chunk.length <= 20)).toBe(true);
    expect(chunks.join("")).toBe(link);
    expect(chunkMarkdownText("`[a b](url)` trailing", 10)).toEqual(["`[a", "b](url)`", "trailing"]);
  });

  it("keeps prose after inline triple-backtick code outside fences", () => {
    expect(
      chunkMarkdownText("```literal```\nParagraph outside code with ordinary words.", 32),
    ).toEqual(["```literal```", "Paragraph outside code with", "ordinary words."]);
  });

  it.each(["length", "newline"] as const)("preserves fenced whitespace in %s mode", (mode) => {
    for (const { body, limit, syntheticNewline } of [
      ...["    ", "\t", " \t "].map((indent) => ({
        body: `${indent}value = 1\n`.repeat(10),
        limit: 34,
        syntheticNewline: false,
      })),
      { body: "abc def ghi jkl mno", limit: 14, syntheticNewline: true },
    ]) {
      const chunks = chunkMarkdownTextWithMode(
        `\`\`\`txt\n${body}${syntheticNewline ? "\n" : ""}\`\`\``,
        limit,
        mode,
      );
      expect(chunks.length).toBeGreaterThan(1);
      expectFencesBalanced(chunks, limit);
      expect
        .soft(chunks.map((chunk) => chunk.slice(7, syntheticNewline ? -4 : -3)).join(""), body)
        .toBe(body);
    }
  });

  it("keeps fenced blocks intact at a safe break", () => {
    const fence = "```bash\nline1\nline2\n```";
    const chunks = chunkMarkdownText(`${"p".repeat(60)}\n\n${fence}\n\n${"s".repeat(60)}`, 40);
    expect(chunks.filter((chunk) => chunk.trimEnd() === fence).length).toBeGreaterThan(0);
    expectFencesBalanced(chunks);
  });

  it.each([
    ["```", "txt", "a".repeat(500), 120],
    ["~~~", "sh", "x".repeat(600), 140],
    ["````", "md", "y".repeat(600), 140],
    ["  ```", "js", `  ${"z".repeat(600)}`, 160],
  ] as const)("splits %s fences", (marker, language, body, limit) => {
    const prefix = `${marker}${language}\n`;
    const chunks = chunkMarkdownText(`${prefix}${body}\n${marker}`, limit);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.startsWith(prefix)).toBe(true);
      expect(chunk.trimEnd().endsWith(marker)).toBe(true);
    }
    expectFencesBalanced(chunks, limit);
  });

  it.each([
    [
      "an ordered list item",
      "1.  Run:\n\n    ```sh\n    if ready; then\n      echo go\n    fi\n    ```\n\n    Then test.\n2.  Done",
      [
        "1.  Run:\n",
        "```sh\nif ready; then\n  echo go\n```",
        "```sh\nfi\n```\n\nThen test.\n\n2.  Done",
      ],
    ],
    [
      "a nested list item",
      "- Setup\n  - Run:\n\n    ```sh\n    if ready; then\n      echo go\n    fi\n    ```\n  - Done",
      ["- Setup\n  - Run:\n", "```sh\nif ready; then\n  echo go\n```", "```sh\nfi\n```\n- Done"],
    ],
    [
      "a tab-indented list item",
      "- Run:\n\n\t```sh\n\tif ready; then\n\t\techo go\n\tfi\n\t```\n- Done",
      ["- Run:\n", "```sh\nif ready; then\n\techo go\n```", "```sh\nfi\n```\n- Done"],
    ],
    [
      "a list item with a tab across its indent",
      "- Run:\n\n  ```sh\n  if ready; then\n\techo go\n  fi\n  ```\n- Done",
      ["- Run:\n", "```sh\nif ready; then\n  echo go\n```", "```sh\nfi\n```\n- Done"],
    ],
    [
      "a list item with less indent than the fence",
      "- Run:\n\n    ```py\n  if ready:\n      work()\n    done()\n    ```\n- Done",
      ["- Run:\n", "```py\nif ready:\n  work()\n```", "```py\ndone()\n```\n- Done"],
    ],
    [
      "a list item with a fence marker in its code",
      "- Run:\n\n   ```md\n   Example:\n\n      ```\n   Done\n   ```\n- Done",
      ["- Run:\n", " ```md\n Example:\n\n    ```\n ```", " ```md\n Done\n ```\n- Done"],
    ],
    [
      "a quote in a list with a tab before a fence marker in its code",
      "- Run:\n\n  > ```md\n  > Example:\n  > \t```\n  > Done\n  > ```\n- Done",
      ["- Run:\n", "> ```md\n> Example:\n>     ```\n> ```", "> ```md\n> Done\n> ```\n- Done"],
    ],
    [
      "a quote in a list with a carriage return after a fence marker in its code",
      "- Run:\n\n  > ```md\n  > Example:\n  > \t```\r  > Done\n  > ```\n- Done",
      ["- Run:\n", "> ```md\n> Example:\n>     ```\n> ```", "> ```md\n> Done\n> ```\n- Done"],
    ],
    [
      "a list item with a tab before a fence marker in its code",
      "10. Run:\n\n    ```md\n    Example:\n    \t```\n    Done, then go\n    ```\n11. Done",
      ["10. Run:\n", "```md\nExample:\n\t```\n```", "```md\nDone, then go\n```\n\n11. Done"],
    ],
    [
      "a list item that ends without a closing fence",
      "10. First run this:\n\n    ```sh\n    echo go\n  Then check.",
      ["10. First run this:\n", "```sh\necho go\n```\n  Then check."],
    ],
    [
      "a list marker line",
      "- ```sh\n  if ready; then\n    echo go\n  fi\n  ```\n- Done",
      ["- ```sh\n  if ready; then\n  ```", "```sh\n  echo go\nfi\n```\n- Done"],
    ],
    [
      "a list inside a block quote",
      "> 10. Run:\n>\n>     ```sh\n>     if ready; then\n>       echo go\n>     fi\n>     ```\n> 11. Done",
      [
        "> 10. Run:\n>",
        "> ```sh\n> if ready; then\n> ```",
        "> ```sh\n>   echo go\n> fi\n> ```",
        "> 11. Done",
      ],
    ],
    [
      "a block quote",
      `> \`\`\`sh\n> ${"x".repeat(36)}\n> \`\`\``,
      [`> \`\`\`sh\n> ${"x".repeat(18)}\n> \`\`\``, `> \`\`\`sh\n> ${"x".repeat(18)}\n> \`\`\``],
    ],
    [
      "a block quote without a space after its marker",
      `>\`\`\`sh\n> ${"x".repeat(20)}  keep\n>\`\`\``,
      [`>\`\`\`sh\n> ${"x".repeat(20)}\n>\`\`\``, ">```sh\n>   keep\n>```"],
    ],
    [
      "a deeply nested list item",
      `1. A\n   1. B\n      1. Run:\n\n         \`\`\`sh\n         ${"x".repeat(30)}\n         \`\`\`\n2. Done`,
      [
        "1. A\n   1. B\n      1. Run:\n",
        `\`\`\`sh\n${"x".repeat(24)}\n\`\`\``,
        `\`\`\`sh\n${"x".repeat(6)}\n\`\`\`\n\n2. Done`,
      ],
    ],
    [
      "a list item that ends with a long line and no closing fence",
      `- Run:\n\n  \`\`\`sh\n  ${"x".repeat(30)}\n\nThen check.`,
      [
        "- Run:\n",
        `\`\`\`sh\n${"x".repeat(24)}\n\`\`\``,
        `\`\`\`sh\n${"x".repeat(6)}\n\`\`\`\n\nThen check.`,
      ],
    ],
    [
      "a list item followed by a separate unindented fence",
      "- Run:\n\n  ```sh\n  if ready; then\n    echo go\n  fi\n```\n\nThen check.",
      ["- Run:\n", "```sh\nif ready; then\n  echo go\n```", "```sh\nfi\n```\n```\n\nThen check."],
    ],
    [
      "a list item that ends when its content dedents after a blank line",
      "- Run:\n\n  ```sh\n  echo one\n  echo two\n\necho three\n  ```\n\nThen check.",
      ["- Run:\n", "```sh\necho one\necho two\n```\n", "echo three\n  ```\n\nThen check."],
    ],
    [
      "a list item without a closing fence before the next block",
      "- Run:\n\n  ```sh\n  echo one\n  echo two\n\nThen check.\n\n```\necho three\n```",
      ["- Run:\n", "```sh\necho one\necho two\n```\n", "Then check.\n\n```\necho three\n```"],
    ],
    [
      "a list item with a fence marker at the end of a cut line",
      `- \`\`\`sh\n  ${"x".repeat(18)}\`\`\`\n  echo go\n  \`\`\`\n- Done`,
      [`- \`\`\`sh\n  ${"x".repeat(17)}\n  \`\`\``, "```sh\nx```\necho go\n```\n- Done"],
    ],
    [
      "nested quotes with an indented fence marker in a cut line",
      "> > ```sh\n> > echo one\n> >     ```\n> > echo two\n> > ```",
      [
        "> > ```sh\n> > echo one\n> > ```",
        "> > ```sh\n> >     ```\n> > ```",
        "> > ```sh\n> > echo two\n> > ```",
      ],
    ],
    [
      "plain text with a fence marker at the end of a cut line",
      `\`\`\`sh\n${"x".repeat(24)}\`\`\`\necho go\n\`\`\`\nDone`,
      [`\`\`\`sh\n${"x".repeat(23)}\n\`\`\``, "```sh\nx```\necho go\n```\nDone"],
    ],
  ])("keeps a fence in %s valid in every chunk", (_container, text, expected) => {
    expect(chunkMarkdownText(text, 34)).toEqual(expected);
  });

  it.each([
    ["", 361, "\n11. Next step after the list item.\n", "length"],
    ["  ", 306, "\n11. Next step after the list item.\n", "length"],
    ["\u00a0", 330, "", "length"],
    ["", 361, "", "length"],
    ["\u00a0", 330, "", "newline"],
  ] as const)(
    "closes a detached list fence (%j suffix, %s lines, %j, %s mode)",
    (suffix, lineCount, nextStep, mode) => {
      const codeLine = `echo hello${suffix}`;
      const code = Array<string>(lineCount).fill(codeLine);
      const text =
        "10. First run this:\n\n    ```sh\n" +
        code.map((line) => `    ${line}`).join("\n") +
        nextStep;
      const chunks = chunkMarkdownTextWithMode(text, 4_000, mode);

      expect(chunks).toEqual([
        mode === "newline" ? "10. First run this:" : "10. First run this:\n",
        `\`\`\`sh\n${code.join("\n")}\n\`\`\``,
        ...(nextStep ? [nextStep.slice(1)] : []),
      ]);
      expectFencesBalanced(chunks, 4_000);
    },
  );

  it.each(["", "\n\n```\nfinal code"])(
    "keeps dedented prose and later fences outside a detached list fence (%j)",
    (suffix) => {
      const tail = `After the list.\n\n\`\`\`\nother code\n\`\`\`${suffix}`;
      const text = `- Run:\n  \`\`\`sh\n  ${"x".repeat(4_100)}\n${tail}`;
      const chunks = chunkMarkdownText(text, 4_000);

      expect(chunks.at(-1)).toContain(`\n\`\`\`\n${tail}`);
      expectFencesBalanced(chunks.slice(0, -1), 4_000);
    },
  );

  it.each(["\n```", ""])(
    "keeps a standalone fence alongside an unclosed list fence (%j ending)",
    (ending) => {
      const tail = "```\necho other" + ending;
      const text = `- Run:\n  \`\`\`sh\n  ${"x".repeat(4_100)}\n\n${tail}`;
      const chunks = chunkMarkdownText(text, 4_000);

      expect(chunks.at(-1)).toContain(`\n\`\`\`\n\n${tail}`);
      expectFencesBalanced(ending ? chunks : chunks.slice(0, -1), 4_000);
    },
  );

  it.each(["\u00a0", ""])(
    "preserves a whitespace-only line at the end of detached code (%j)",
    (space) => {
      const text = `10. Run:\n    \`\`\`sh\n    ${"x".repeat(4_100)}\n    ${space}\n11. Done`;
      const chunks = chunkMarkdownText(text, 4_000);

      expect(chunks.at(-1)).toContain(`\n${space}\n\`\`\`\n11. Done`);
      expectFencesBalanced(chunks, 4_000);
    },
  );

  it("treats backticks followed by a nonbreaking space as code inside a list fence", () => {
    const text = `10. Run:\n    \`\`\`sh\n    ${"x".repeat(4_100)}\n    \`\`\`\u00a0\n11. Done`;

    expect(chunkMarkdownText(text, 4_000)).toEqual([
      "10. Run:",
      `\`\`\`sh\n${"x".repeat(3_990)}\n\`\`\``,
      `\`\`\`sh\n${"x".repeat(110)}\n\`\`\`\u00a0\n\`\`\`\n11. Done`,
    ]);
  });

  it("cuts a line of literal backticks where neither part closes the fence", () => {
    const text = `- Run:\n\n  \`\`\`md\n  seed\n  ${"`".repeat(3_991)}x\n  \`\`\``;

    expect(chunkMarkdownText(text, 4_000)).toEqual([
      "- Run:\n",
      "```md\nseed\n```",
      "```md\n``\n```",
      `\`\`\`md\n${"`".repeat(3_989)}x\n\`\`\``,
    ]);
  });

  it.each([
    ["at the top level", "", []],
    ["in a list", "- Run:\n\n  ", ["- Run:\n"]],
  ])("sends no empty code block before literal backticks %s", (_name, before, sentBefore) => {
    const indent = before ? "  " : "";
    const text = `${before}\`\`\`md\n${indent}${"`".repeat(3_991)}x\n${indent}\`\`\``;

    expect(chunkMarkdownText(text, 4_000)).toEqual([
      ...sentBefore,
      "```md\n``\n```",
      `\`\`\`md\n${"`".repeat(3_989)}x\n\`\`\``,
    ]);
  });

  it.each([
    ["a quote marker", "", ">", 3_989],
    ["a quote marker in a quote", "> ", ">", 3_983],
    ["a tab", "", "\t", 3_989],
    ["four spaces", "", "    ", 3_986],
  ])("sends literal backticks behind %s with their opening fence", (_name, quote, code, sent) => {
    const text = `${quote}\`\`\`md\n${quote}${code}${"`".repeat(sent + 2)}\n${quote}next\n${quote}\`\`\``;

    expect(chunkMarkdownText(text, 4_000)).toEqual([
      `${quote}\`\`\`md\n${quote}${code}${"`".repeat(sent)}\n${quote}\`\`\``,
      `${quote}\`\`\`md\n${quote}\`\`\n${quote}next\n${quote}\`\`\``,
    ]);
  });

  it("sends a tab and literal backticks with the opening fence of a detached quote", () => {
    const text = `- Run:\n\n  > \`\`\`md\n  > \t${"`".repeat(3_982)}\n  > next\n  > \`\`\``;

    expect(chunkMarkdownText(text, 4_000)).toEqual([
      "- Run:\n",
      `> \`\`\`md\n>     ${"`".repeat(3_980)}\n> \`\`\``,
      "> ```md\n> ``\n> next\n> ```",
    ]);
  });

  it("moves no line that is too long for a message of its own", () => {
    const [first] = chunkMarkdownText(`\`\`\`md\n    ${"`".repeat(3_991)}\nnext\n\`\`\``, 4_000);

    expect(first).toBe(`\`\`\`md\n    ${"`".repeat(3_986)}\n\`\`\``);
  });

  it("moves no line that its expanded tab makes too long for a message", () => {
    const text = `- Run:\n\n  > \`\`\`md\n  > \t${"`".repeat(3_983)}\n  > next\n  > \`\`\``;
    const [, first] = chunkMarkdownText(text, 4_000);

    expect(first).toBe(`> \`\`\`md\n>     ${"`".repeat(3_980)}\n> \`\`\``);
  });

  it("moves a line that only a message of its own can cut without closing the fence", () => {
    const text = `> - \`\`\`md\n>   \t${"`".repeat(3_981)}\n>   next\n>   \`\`\``;

    expect(chunkMarkdownText(text, 4_000)).toEqual([
      "> - ```md\n>   ```",
      `> \`\`\`md\n>     ${"`".repeat(3_980)}\n> \`\`\``,
      "> ```md\n> `\n> next\n> ```",
    ]);
  });

  it.each([
    ["at the top level", "", "", []],
    ["in a list", "- Run:\n\n  ", "", ["- Run:\n"]],
    ["behind four spaces in a list", "- Run:\n\n  ", "  ", ["- Run:\n"]],
  ])(
    "keeps literal backticks that are longer than a message as code %s",
    (_name, before, ownIndent, sentBefore) => {
      const indent = before ? "  " : "";
      const text = `${before}\`\`\`md\n${indent}${ownIndent}${"`".repeat(4_004)}x\n${indent}next\n${indent}\`\`\``;

      expect(chunkMarkdownText(text, 4_000)).toEqual([
        ...sentBefore,
        `\`\`\`md\n${ownIndent}\`\`\n\`\`\``,
        `\`\`\`md\n    ${"`".repeat(3_986)}\n\`\`\``,
        `\`\`\`md\n${"`".repeat(16)}x\nnext\n\`\`\``,
      ]);
    },
  );

  it("sends every literal backtick when they fill several messages", () => {
    expect(chunkMarkdownText(`\`\`\`md\n${"`".repeat(9_000)}x\n\`\`\``, 4_000)).toEqual([
      "```md\n``\n```",
      `\`\`\`md\n    ${"`".repeat(3_986)}\n\`\`\``,
      `\`\`\`md\n    ${"`".repeat(3_986)}\n\`\`\``,
      `\`\`\`md\n${"`".repeat(1_026)}x\n\`\`\``,
    ]);
  });

  it.each(["length", "newline"] as const)(
    "keeps a list fence after a literal HTML tag valid in %s mode",
    (mode) => {
      const text = `10. Run:\n    <div>\n    \`\`\`sh\n    ${"x".repeat(4_100)}\n    \`\`\`\n11. Done`;

      expect(chunkMarkdownTextWithMode(text, 4_000, mode)).toEqual([
        "10. Run:\n    <div>",
        `\`\`\`sh\n${"x".repeat(3_990)}\n\`\`\``,
        `\`\`\`sh\n${"x".repeat(110)}\n\`\`\`\n\n11. Done`,
      ]);
    },
  );

  it.each<[string, number, string[]]>([
    [
      "10. Run:\n\n    > > > > > > > draft\n\n    ```\n    go\n    ```",
      12,
      ["10. Run:\n", "    > > > >", "> > > draft", "```\ngo\n```"],
    ],
    [
      "- > one\n  > abcdefghijklmnop\n\n  ```\n  go\n  ```",
      12,
      ["- > one", "> abcdefghij", "klmnop\n", "```\ngo\n```"],
    ],
    ["1. 10. ```\n       go\n       ```", 5, ["1. 10", ". ```", "\ngo\n`", "``"]],
  ])("keeps every list and quote marker of %j at %i characters", (text, limit, expected) => {
    expect(chunkMarkdownText(text, limit)).toEqual(expected);
  });

  runChunkCases(chunkMarkdownText, [
    ...parentheticalCases,
    ["abc \u0301def", 4, ["abc", " \u0301de", "f"]],
    ["abc  def", 4, ["abc", " def"]],
  ]);

  it("hard-breaks when a parenthetical exceeds the limit", () => {
    const text = `(${"a".repeat(80)})`;
    const chunks = chunkMarkdownText(text, 20);
    expect(chunks[0]?.length).toBe(20);
    expect(chunks.join("")).toBe(text);
  });

  it.each([
    [`token.${"A".repeat(4200)}`, 4000, 3, false],
    ["A".repeat(4200), 2000, 4, true],
  ] as const)("bounds oversized fence header %s at %i", (payload, limit, maxChunks, bareReopen) => {
    const chunks = chunkMarkdownText(`\`\`\`${payload}\n\`\`\``, limit);
    expect(chunks.length).toBeLessThanOrEqual(maxChunks);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(limit);
    }
    if (bareReopen) {
      expect(chunks[1]?.startsWith("```\n")).toBe(true);
    } else {
      expect(chunks.join("").replaceAll("`", "").replaceAll("\n", "")).toBe(payload);
    }
    expectFencesBalanced(chunks.slice(1));
  });

  it("keeps the full opening line when it fits the reopen budget", () => {
    const openLine = `\`\`\`language-${"A".repeat(1_488)}`;
    const chunks = chunkMarkdownText(`${openLine}\n${"x".repeat(1_200)}\n\`\`\``, 2_000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith(`${openLine}\n`)).toBe(true);
    }
    expectFencesBalanced(chunks, 2_000);
  });

  it("keeps the hard limit when synthetic fence balancing cannot fit", () => {
    const text = `\`\`\`\n${"x".repeat(20)}\n\`\`\``;
    for (const limit of [5, 6, 8]) {
      const chunks = chunkMarkdownText(text, limit);
      expect(
        chunks.every((chunk) => chunk.length <= limit),
        `limit ${limit}`,
      ).toBe(true);
      expect(chunks.length, `limit ${limit}`).toBeLessThanOrEqual(Math.ceil(text.length / limit));
      expect(chunks.join(""), `limit ${limit}`).toBe(text);
    }
  });

  it.each([
    { text: `\`\`\`txt\n${"a".repeat(300)}\n\`\`\``, limit: 60 },
    { text: `\`\`\`${"x".repeat(12)}\nbody-content-long\n\`\`\``, limit: 20 },
  ])("never emits empty fenced chunks at limit $limit", ({ text, limit }) => {
    const chunks = chunkMarkdownText(text, limit);
    expect(chunks.every((chunk) => chunk.length <= limit)).toBe(true);
    expectNoEmptyFencedChunks(chunks);
  });
});

describe("chunkByNewline", () => {
  const [one, two, three] = ["Line one", "Line two", "Line three"] as const;
  it.each<[string, number, string[], { trimLines: false }?]>([
    [`${one}\n${two}\n${three}`, 1000, [one, two, three]],
    [`${one}\n\n\n${two}\n\n${three}`, 1000, [one, `\n\n${two}`, `\n${three}`]],
    [`  ${one}  \n  ${two}  `, 1000, [one, two]],
    [" \u0301line\u0600  \n next ", 1000, [" \u0301line\u0600 ", "next"]],
    [`\n\n${one}\n${two}`, 1000, [`\n\n${one}`, two]],
    [`${one}\n\n`, 1000, [`${one}\n\n`]],
    ["x" + "\n".repeat(50), 10, ["x" + "\n".repeat(9)]],
    ["😀\n\n", 3, ["😀\n"]],
    ["\n😀", 2, ["😀"]],
    ["a\n\n😀", 2, ["a", "😀"]],
    ["\n😀\n\n", 2.9, ["😀"]],
    ["  x \n\n", 5, ["  x \n"], { trimLines: false }],
    ["x\n\n", 0, ["x\n\n"]],
    ["  indented line  \nNext", 1000, ["  indented line  ", "Next"], { trimLines: false }],
  ])("chunks lines in %j at %i", (text, limit, expected, options) => {
    expect(chunkByNewline(text, limit, options)).toEqual(expected);
  });

  it.each(["", "   \n\n   "] as const)("returns empty array for input %j", (text) => {
    expect(chunkByNewline(text, 100)).toStrictEqual([]);
  });
});

describe("chunkTextWithMode", () => {
  it.each([
    ["length", "Line one\nLine two"],
    ["newline", "Para one\n\nPara two"],
  ] as const)("packs short text in %s mode", (mode, text) => {
    expect(chunkTextWithMode(text, 1000, mode)).toEqual([text]);
  });
});

describe("chunkMarkdownTextWithMode", () => {
  it.each([
    [1000, [`${newlineModeFence}\n\nAfter`]],
    [newlineModeFence.length + 1, [newlineModeFence, "After"]],
  ] as const)("packs fenced paragraphs at limit %s", (limit, expected) => {
    expect(chunkMarkdownTextWithMode(`${newlineModeFence}\n\nAfter`, limit, "newline")).toEqual(
      expected,
    );
  });

  it("packs multiple paragraphs up to the limit in newline mode", () => {
    expect(chunkMarkdownTextWithMode("Alpha\n\nBeta\n\nGamma", 14, "newline")).toEqual([
      "Alpha\n\nBeta",
      "Gamma",
    ]);
  });

  it.each(["\n", "\n\n"])(
    "keeps a list fence across a %j separator in newline mode",
    (separator) => {
      const text = `10. Run:${separator}    \`\`\`sh\n    echo one\n\n    echo two\n    \`\`\`\n11. Done\n\nBye`;
      const [step, ...rest] = chunkMarkdownTextWithMode(text, 34, "newline");
      expect(step?.trimEnd()).toBe("10. Run:");
      expect(rest).toEqual(["```sh\necho one\n\necho two\n```", "11. Done", "Bye"]);
    },
  );

  it("keeps the paragraphs before a list fence apart in newline mode", () => {
    const heading = `- ${"h".repeat(78)}`;
    const [first, second] = ["a".repeat(1_980), "b".repeat(1_980)];
    const text = `${heading}\n\n      ${first}\n      ${second}\n\n  \`\`\`sh\n  echo go\n  \`\`\`\n- Done`;

    expect(chunkMarkdownTextWithMode(text, 4_000, "newline")).toEqual([
      heading,
      `    ${first}\n    ${second}`,
      "```sh\necho go\n```\n- Done",
    ]);
  });

  it("keeps text aligned when a message starts inside a list item in newline mode", () => {
    const text =
      "10. Flags:\n\n    -v  prints more,\n        twice for all\n\n    ```sh\n    go\n    ```";

    expect(chunkMarkdownTextWithMode(text, 45, "newline")).toEqual([
      "10. Flags:",
      "-v  prints more,\n    twice for all",
      "```sh\ngo\n```",
    ]);
  });

  it("finds a list fence after dropping spaces before a blank line in newline mode", () => {
    const text = `10. Run:  \n\n    \`\`\`sh\n    ${"x".repeat(40)}\n    \`\`\`\n\n    Then test.  \n\n11. Done`;

    expect(chunkMarkdownTextWithMode(text, 34, "newline")).toEqual([
      "10. Run:",
      `\`\`\`sh\n${"x".repeat(24)}\n\`\`\``,
      `\`\`\`sh\n${"x".repeat(16)}\n\`\`\``,
      "Then test.\n\n11. Done",
    ]);
  });

  it("splits paragraphs on their own when one starts inside a fence in newline mode", () => {
    const text = "10. Run:\n    ```sh\n    one\n\n\u00a0\n\n    two\n    ```\n11. Done";

    expect(chunkMarkdownTextWithMode(text, 30, "newline")).toEqual([
      "10. Run:\n    ```sh\n    one",
      "    two\n    ```\n11. Done",
    ]);
  });

  it.each([
    ["10. Run:\n\n    ```sh\n    go\n    \u00a0", ["10. Run:", "```sh\ngo\n\u00a0\n```"]],
    ["> ```sh\n> go\u00a0\n\n- Done", ["> ```sh\n> go\u00a0", "- Done"]],
    ["- Run:\n\n  ```sh\n  go\n  ```\u00a0", ["- Run:", "```sh\ngo\n```"]],
    ["- Run:\n\n  ```sh\n  go ```\u00a0", ["- Run:", "```sh\ngo ```\u00a0\n```"]],
    ["- Run:\n\n  ```sh\n  > ```\u00a0", ["- Run:", "```sh\n> ```\u00a0\n```"]],
    ["- Run:\n\n  ```sh\n      ```\u00a0", ["- Run:", "```sh\n    ```\u00a0\n```"]],
    ["- Run:\n\n   ```\n      ```\u00a0", ["- Run:", "```\n   ```\u00a0\n```"]],
    ["- Run:\n\n  ```\n  go\n\t  ```\u00a0", ["- Run:", "```\ngo\n    ```\u00a0\n```"]],
    ["- Run this:\n\n  ```\n  go\n\t```\u00a0", ["- Run this:", "```\ngo\n```"]],
    ["- Run this:\n\n  ```\n  go\n  \t```\u00a0", ["- Run this:", "```\ngo\n```"]],
    ["- Run:\n\n  ```sh\n  go\u2028```\u00a0", ["- Run:", "```sh\ngo\u2028```\u00a0\n```"]],
    ["- Run this:\n\n  ```\n  \u00a0", ["- Run this:", "```\n\u00a0\n```"]],
  ])("keeps the end of the code in %j in newline mode", (text, expected) => {
    expect(chunkMarkdownTextWithMode(text, 20, "newline")).toEqual(expected);
  });

  it("keeps an astral character whole when a positive hard limit starts on its pair", () => {
    expect(chunkMarkdownTextWithMode("A😀B", 1, "length")).toEqual(["A", "😀", "B"]);
  });

  it.each([1.5, Number.NaN])("keeps astral text whole at limit %s", (limit) => {
    for (const mode of ["length", "newline"] as const) {
      expect(chunkMarkdownTextWithMode("😀", limit, mode)).toEqual(["😀"]);
    }
  });
});

describe("resolveChunkMode", () => {
  const newline = { streaming: { chunkMode: "newline" as const } };
  const providerCfg = { channels: { signal: newline } };
  const accountCfg = {
    channels: {
      signal: {
        streaming: { chunkMode: "length" as const },
        accounts: { primary: newline },
      },
    },
  };

  it.each([
    [undefined, "telegram", undefined, "length"],
    [providerCfg, "__internal__", undefined, "length"],
    [providerCfg, "signal", undefined, "newline"],
    [providerCfg, "discord", undefined, "length"],
    [accountCfg, "signal", "primary", "newline"],
    [accountCfg, "signal", "other", "length"],
  ] as const)("resolves chunk mode for %j/%s/%s", (cfg, provider, accountId, expected) => {
    expect(resolveChunkMode(cfg as never, provider, accountId)).toBe(expected);
  });
});

describe("auto-reply grapheme boundaries", () => {
  const markdownLength = (text: string, limit: number) =>
    chunkMarkdownTextWithMode(text, limit, "length");
  it.each([
    { chunker: chunkByNewline, text: "😀".repeat(30), limit: 11 },
    { chunker: markdownLength, text: `a${"😀".repeat(20_000)}`, limit: 32_768 },
    { chunker: chunkByNewline, text: "😀😀", limit: 1.5, expected: ["😀", "😀"] },
  ])("preserves surrogates at a hard boundary of $limit", ({ chunker, text, limit, expected }) => {
    const chunks = chunker(text, limit);
    expect(chunks.join("")).toBe(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => !/[\uD800-\uDBFF]$/u.test(chunk))).toBe(true);
    expect(chunks.every((chunk) => !/^[\uDC00-\uDFFF]/u.test(chunk))).toBe(true);
    if (expected) {
      expect(chunks).toEqual(expected);
      expect(chunks).not.toContain("");
    }
  });

  for (const chunker of [chunkByNewline, chunkMarkdownText]) {
    describe(chunker.name, () =>
      runChunkCases(chunker, [
        ["aaaaaaaaaa👨‍👩‍👧‍👦Z", 12, ["aaaaaaaaaa", "👨‍👩‍👧‍👦Z"]],
        ["👨‍👩‍👧‍👦", 4, ["👨‍", "👩‍", "👧‍", "👦"]],
      ]),
    );
  }
  runChunkCases(chunkByNewline, [["head\n\n\n\n\n\n\n👨‍👩‍👧‍👦Z", 12, ["head", "\n👨‍👩‍👧‍👦", "Z"]]]);
  runChunkCases(chunkMarkdownText, [
    ["\u0600 \u0301abcd", 4, ["\u0600 \u0301a", "bcd"]],
    ["```txt\naaaaaaaaaaa👨‍👩‍👧‍👦Z\n```", 24, ["```txt\naaaaaaaaaaa\n```", "```txt\n👨‍👩‍👧‍👦Z\n```"]],
  ]);
});

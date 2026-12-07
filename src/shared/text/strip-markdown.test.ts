import { describe, expect, it } from "vitest";
import {
  MarkdownProjectionLimitError,
  projectBoundedSpeechMarkdown,
  stripMarkdown,
} from "./strip-markdown.js";

describe("stripMarkdown HTML projection", () => {
  it.each([
    ["<b>Checking</b><br>results<hr>Next", "Checking\nresults\nNext"],
    ["Before <script>\nconst tag = `</script>`;\nAfter", "Before `;\nAfter"],
    ["Before <script>unfinished", "Before"],
    ["Checking<style>\n\n.hidden { color: red }\n\n</style> results", "Checking results"],
    ["Checking <!-- hidden\n\nprivate renderer note\n\n--> results", "Checking  results"],
    ["Use `<progress>` and &lt;progress&gt; literally", "Use <progress> and <progress> literally"],
    ["Use \\<progress> literally", "Use <progress> literally"],
    ["```html\n<script>example()</script>\n```", "<script>example()</script>"],
    [
      'Checking [results][r] next.\n\n[r]: https://example.com "<script>"',
      "Checking results next.",
    ],
    [
      'Checking ![<progress>](https://example.com/image.png "<script>") next.',
      "Checking <progress> next.",
    ],
    ["Checking [<b>results</b>](https://example.com) next.", "Checking results next."],
    ['**A**<b>B</b> `<keep>` [C](https://example.com "<title>")<i>D</i>', "AB <keep> CD"],
  ])("omits authored HTML while preserving visible text: %s", (input, expected) => {
    expect(stripMarkdown(input, { stripHtml: true, linkStyle: "label" })).toBe(expected);
  });
});

describe("stripMarkdown table projection", () => {
  const tableHeader = "| ID | Value |\n| --- | --- |\n";
  const codeRow = "| item | `  go  ` |";

  it.each([
    [codeRow, "item\n• Value:  go "],
    [codeRow + "\n| after | Done |", "item\n• Value:  go \n\nafter\n• Value: Done"],
    ["| item |   go   |", "item\n• Value: go"],
    ["| [item](https://example.com) | `   ` |", "item (https://example.com)\n• Value:    "],
  ])("preserves inline-code whitespace and trims cell padding: %s", (rows, expected) => {
    expect(stripMarkdown(tableHeader + rows)).toBe(expected);
  });
});

describe("bounded Markdown speech projection", () => {
  const table = "ID|Temperature\n---|---\nA|1\nB|2\nC|3";

  it("reuses a verbatim paragraph without bypassing speech cleanup or charging its text twice", () => {
    const prose = "The library  is open!!!";
    // Admit the source, three block tokens, and the generated paragraph separator.
    expect(projectBoundedSpeechMarkdown(prose, { maxWorkUnits: prose.length + 5 })).toBe(
      "The library is open!",
    );
    const formatted = `**${prose}**`;
    expect(() =>
      projectBoundedSpeechMarkdown(formatted, { maxWorkUnits: formatted.length + 5 }),
    ).toThrow(MarkdownProjectionLimitError);
  });

  it("keeps table labels and line breaks when the projection fits", () => {
    expect(projectBoundedSpeechMarkdown(table, { maxWorkUnits: 256 })).toBe(
      "A\nTemperature: 1\n\nB\nTemperature: 2\n\nC\nTemperature: 3",
    );
  });

  it("charges repeated row headings even when the source fits", () => {
    // Both inputs fit the same parser allowance. Repeating the heading for the third row does not.
    expect(projectBoundedSpeechMarkdown(table.replace("\nC|3", ""), { maxWorkUnits: 128 })).toBe(
      "A\nTemperature: 1\n\nB\nTemperature: 2",
    );
    expect(() => projectBoundedSpeechMarkdown(table, { maxWorkUnits: 128 })).toThrow(
      MarkdownProjectionLimitError,
    );
  });

  it("checks raw source before whitespace or markup is removed", () => {
    expect(() => projectBoundedSpeechMarkdown("  **Hi**  ", { maxWorkUnits: 8 })).toThrow(
      MarkdownProjectionLimitError,
    );
  });

  it("retains speech cleanup and decodes entities only once", () => {
    expect(
      projectBoundedSpeechMarkdown("**Read** [this](https://example.com) &amp;amp; wait!!!"),
    ).toBe("Read this &amp; wait!");
  });

  it("bounds the fence classifier's parser before returning the code fallback", () => {
    const source = "```\nhello world\n```";
    const fencedCodeFallback = { minRatio: 0.5, text: "See screen." };
    // One source read and one block token suffice; no speech IR is needed for this reply.
    expect(
      projectBoundedSpeechMarkdown(source, { fencedCodeFallback, maxWorkUnits: source.length + 1 }),
    ).toBe("See screen.");
    expect(() =>
      projectBoundedSpeechMarkdown(source, { fencedCodeFallback, maxWorkUnits: source.length }),
    ).toThrow(MarkdownProjectionLimitError);
  });
});

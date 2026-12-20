import { describe, expect, it } from "vitest";
import { BLOCKQUOTE_MARKERS_ONLY_LINE } from "./text-styles-shared.js";
import { parseZalouserTextStyles } from "./text-styles.js";
import { TextStyle } from "./zca-constants.js";

describe("parseZalouserTextStyles", () => {
  it("preserves leading blank lines and shifts ranges", () => {
    expect(parseZalouserTextStyles("\n**x**")).toEqual({
      text: "\nx",
      styles: [{ start: 1, len: 1, st: TextStyle.Bold }],
    });
    expect(parseZalouserTextStyles("x\n  \n")).toEqual({ text: "x\n\n", styles: [] });
    expect(parseZalouserTextStyles("x\n  ")).toEqual({ text: "x\n", styles: [] });
    expect(parseZalouserTextStyles(">\n**x**")).toEqual({
      text: "\nx",
      styles: [{ start: 1, len: 1, st: TextStyle.Bold }],
    });
    expect(parseZalouserTextStyles(">   \n**x**")).toEqual({
      text: "\nx",
      styles: [{ start: 1, len: 1, st: TextStyle.Bold }],
    });
  });

  it("keeps inline code and plain math markers literal", () => {
    expect(parseZalouserTextStyles("before `inline *code*` after\n2 * 3 * 4")).toEqual({
      text: "before `inline *code*` after\n2 * 3 * 4",
      styles: [],
    });
    expect(parseZalouserTextStyles("`*x`")).toEqual({ text: "`*x`", styles: [] });
    expect(parseZalouserTextStyles("***bold**")).toEqual({
      text: "*bold",
      styles: [{ start: 1, len: 4, st: TextStyle.Bold }],
    });
  });

  it.each([
    ["code after an escaped backtick", "\\` `*x*`", "` `*x*`"],
    ["HTML entities resembling projection sentinels", "&#xE000;", "&#xE000;"],
    ["unsupported escapes", "\\[literal]", "\\[literal]"],
    ["hard-break syntax", "line\\\nnext  ", "line\\\nnext  "],
    ["backslash before trailing whitespace", "line\\  ", "line\\  "],
  ])("keeps local literal bytes for %s", (_name, input, text) => {
    expect(parseZalouserTextStyles(input)).toEqual({ text, styles: [] });
  });

  it("keeps emphasis flanking next to protected inline code", () => {
    expect(parseZalouserTextStyles("_foo_`bar`")).toEqual({
      text: "foo`bar`",
      styles: [{ start: 0, len: 3, st: TextStyle.Italic }],
    });
    expect(parseZalouserTextStyles("__foo_bar__")).toEqual({
      text: "foo_bar",
      styles: [{ start: 0, len: 7, st: TextStyle.Bold }],
    });
    expect(parseZalouserTextStyles("_x_*")).toEqual({
      text: "x*",
      styles: [{ start: 0, len: 1, st: TextStyle.Italic }],
    });
    expect(parseZalouserTextStyles("*a**b*")).toEqual({
      text: "a**b",
      styles: [{ start: 0, len: 4, st: TextStyle.Italic }],
    });
    expect(parseZalouserTextStyles("*a***b")).toEqual({
      text: "a**b",
      styles: [{ start: 0, len: 1, st: TextStyle.Italic }],
    });
  });

  it("keeps link syntax literal while styling its label", () => {
    expect(parseZalouserTextStyles("[**label**](https://example.com)")).toEqual({
      text: "[label](https://example.com)",
      styles: [{ start: 1, len: 5, st: TextStyle.Bold }],
    });
  });

  it("parses a long line of nested blockquote markers quickly", () => {
    const line = `${"   >".repeat(28)}x`;
    const started = performance.now();
    const result = parseZalouserTextStyles(`quote:\n${line}\n\ndone`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.text.endsWith("done")).toBe(true);
  });
});

describe("BLOCKQUOTE_MARKERS_ONLY_LINE", () => {
  it("accepts the same short lines as the nested-quantifier form", () => {
    const reference = /^(?: {0,3}>[ \t]?)+[ \t]*$/u;
    const mismatches: string[] = [];
    let lines = [""];
    for (let length = 0; length <= 7; length++) {
      for (const line of lines) {
        if (BLOCKQUOTE_MARKERS_ONLY_LINE.test(line) !== reference.test(line)) {
          mismatches.push(JSON.stringify(line));
        }
      }
      lines = lines.flatMap((line) => [" ", "\t", ">", "x"].map((ch) => line + ch));
    }
    expect(mismatches).toEqual([]);
  });
});

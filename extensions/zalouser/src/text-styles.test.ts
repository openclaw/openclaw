import {
  resolveNodeRuntimeExecutableAsync,
  runCommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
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

  it.each(["> \t", ">    >", ">\t   >"])(
    "preserves marker-only lines and UTF-16 style offsets for %j",
    (marker) => {
      expect(parseZalouserTextStyles(`${marker}\r\n**🦊x**\r\n${marker}`)).toEqual({
        text: "\n🦊x\n",
        styles: [{ start: 1, len: 3, st: TextStyle.Bold }],
      });
    },
  );

  it("preserves a marker-only line between styled and plain text", () => {
    expect(parseZalouserTextStyles("**🦊x**\r\n> \t\r\nend")).toEqual({
      text: "🦊x\n\nend",
      styles: [{ start: 0, len: 3, st: TextStyle.Bold }],
    });
  });

  it("bounds a long failing marker-line check in a Node child", async ({ signal }) => {
    const node = await resolveNodeRuntimeExecutableAsync({ deadline: Date.now() + 5_000 });
    if (!node) {
      throw new Error("A supported Node runtime is required for the regexp regression");
    }
    const script = [
      'await new Promise((resolve) => process.stdout.write(JSON.stringify({ phase: "ready", node: process.versions.node, v8: process.versions.v8, bun: Boolean(process.versions.bun) }) + "\\n", resolve));',
      'if (process.versions.bun || !process.versions.v8) throw new Error("Expected Node/V8");',
      "const pattern = new RegExp(process.argv[1], process.argv[2]);",
      "const started = performance.now();",
      'const matched = pattern.test("   >".repeat(28) + "x");',
      'process.stdout.write(JSON.stringify({ matched, elapsedMs: performance.now() - started }) + "\\n");',
    ].join("\n");
    const result = await runCommandWithTimeout(
      [
        node,
        "--input-type=module",
        "-e",
        script,
        BLOCKQUOTE_MARKERS_ONLY_LINE.source,
        BLOCKQUOTE_MARKERS_ONLY_LINE.flags,
      ],
      {
        timeoutMs: 2_000,
        signal,
        killProcessTree: true,
        requireProcessTreeExtinction: true,
        joinBrokerCleanup: true,
        maxOutputBytes: { stdout: 4096, stderr: 4096 },
        maxCombinedOutputBytes: 8192,
      },
    );
    const lines = result.stdout.trim().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({
      phase: "ready",
      node: expect.stringMatching(/^\d+\.\d+\.\d+/),
      v8: expect.stringMatching(/^\d+\./),
      bun: false,
    });
    expect(result).toMatchObject({
      code: 0,
      termination: "exit",
      signal: null,
      killed: false,
      cleanup: "normal",
      stderr: "",
    });
    expect(result.stdoutTruncatedBytes ?? 0).toBe(0);
    expect(result.stderrTruncatedBytes ?? 0).toBe(0);
    expect(result.outputLimitExceeded).toBeFalsy();
    expect(lines).toHaveLength(2);
    const outcome = JSON.parse(lines[1]!);
    expect(outcome).toEqual({ matched: false, elapsedMs: expect.any(Number) });
  }, 30_000);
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

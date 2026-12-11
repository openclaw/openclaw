/** Tests compact tool metadata formatting for auto-reply progress output. */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
import { withEnv } from "../test-utils/env.js";
import { formatToolAggregate } from "./tool-meta.js";

// Use path.resolve so inputs match the resolved HOME on every platform.
const home = path.resolve("/Users/test");

function withHome<T>(run: () => T): T {
  return withEnv({ HOME: home }, run);
}

describe("tool meta formatting", () => {
  it("shortens home paths with optional colon suffix", () => {
    withHome(() => {
      expect(formatToolAggregate("fs", [`${home}/a.txt`])).toContain("~/a.txt");
      expect(formatToolAggregate("fs", [`${home}/a.txt:12`])).toContain("~/a.txt:12");
      expect(formatToolAggregate("exec", [`cd ${home}/dir && ls`])).toContain("cd ~/dir && ls");
      expect(formatToolAggregate("fs", [""])).toBe("Fs");
    });
  });

  it("round-trips literal read metadata as one Markdown code span", () => {
    const seed = 158523;
    let state = seed;
    const spaces = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return " ".repeat(1 + ((state >>> 16) % 5));
    };
    const inputs = ["notes.txt", "🦞 `draft` ``notes``.md", "\t", "\u00a0"].flatMap((body) => {
      const left = spaces();
      const right = spaces();
      return [`${left}${body}${right}`, `${left}${body}`, `${body}${right}`];
    });
    inputs.push(spaces()); // All-space code must not gain preservation padding.

    const prefix = "Read: ";
    for (const input of inputs) {
      const markdown = formatToolAggregate("read", [input], { markdown: true });
      const { text, styles } = markdownToIR(markdown);
      expect({ text, styles }, `seed ${seed}, input ${JSON.stringify(input)}`).toEqual({
        text: `${prefix}${input}`,
        styles: [{ start: prefix.length, end: prefix.length + input.length, style: "code" }],
      });
    }
  });

  it("preserves path spelling and group order after raw metadata", () => {
    withHome(() => {
      expect(
        formatToolAggregate("fs", [
          "/z/a",
          "/2/a",
          "/z/b",
          "relative/file",
          "/a→b",
          "/1/a",
          "/root",
          "/leaf",
          "/double//file",
          "/trailing/",
        ]),
      ).toBe(
        "Fs: relative/file; /a→b; /z/{a, b}; /2/a; /1/a; /{root, leaf}; /double//file; /trailing/",
      );
    });
  });

  it("returns promptly for a deep path followed by a space", () => {
    const command = `${"/a".repeat(28)}/notes file.txt --help`;
    expect(formatToolAggregate("exec", [command])).toBe(command);
  }, 1_000);

  it("wraps meta in markdown and keeps exec flags outside it", () => {
    withHome(() => {
      const markdown = { markdown: true };
      expect(formatToolAggregate("fs", [`${home}/dir/a.txt`], markdown)).toBe("Fs: `~/dir/a.txt`");
      expect(
        formatToolAggregate("exec", [`cd ${home}/dir && gemini 2>&1 · elevated`], markdown),
      ).toBe("elevated · `cd ~/dir && gemini 2>&1`");
    });
  });
});

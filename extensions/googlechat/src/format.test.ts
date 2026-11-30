import { describe, expect, it, vi } from "vitest";
import { formatGoogleChatTextChunks } from "./format.js";

const formatGoogleChatText = (text: string) => formatGoogleChatTextChunks(text).join("");

const DIALECT_FIXTURES = [
  { name: "bold", input: "**bold**", before: "**bold**", after: "*bold*" },
  {
    name: "raw mention stripping",
    input: "Hello <users/123456789>",
    before: "Hello",
    after: "Hello",
  },
  {
    name: "escaped literal markup",
    input: "\\*literal\\* and \\_plain\\_",
    before: "\\*literal\\* and \\_plain\\_",
    after: "＊literal＊ and ＿plain＿",
  },
] as const;

describe("formatGoogleChatText", () => {
  it.each(DIALECT_FIXTURES)("$name: $before -> $after", ({ input, after }) => {
    expect(formatGoogleChatText(input)).toBe(after);
  });

  it("keeps sanitizer safety while accepting model-authored HTML", () => {
    expect(formatGoogleChatText("<script>alert(1)</script> <b>safe</b>")).toBe("alert(1) *safe*");
    expect(
      formatGoogleChatText('<tool_call>{"target":"<users/1>","token":"secret"}</tool_call>'),
    ).toBe("");
  });

  it("does not reinterpret a literal bullet as a Google Chat list", () => {
    expect(formatGoogleChatText("• literal bullet")).toBe("• literal bullet");
    expect(formatGoogleChatText("\\* not a list")).toBe("＊ not a list");
    expect(formatGoogleChatText("\\- not a list")).toBe("－ not a list");
    expect(formatGoogleChatText("snake_case and 2 * 3")).toBe("snake_case and 2 * 3");
    expect(formatGoogleChatText("\\`one\\` and \\`two\\`")).toBe("｀one｀ and ｀two｀");
  });

  it("keeps dense bullet-list formatting work bounded", () => {
    const input = Array.from({ length: 1_000 }, (_, index) => `- row ${index}`).join("\n");
    const expected = input.replace(/^- /gmu, "* ");
    const sliceSpy = vi.spyOn(String.prototype, "slice");
    let fullMessagePrefixSlices = 0;
    try {
      expect(formatGoogleChatText(input)).toBe(expected);
      fullMessagePrefixSlices = sliceSpy.mock.calls.reduce((count, [start, end], index) => {
        const source = sliceSpy.mock.contexts[index];
        return String(source).length === input.length && start === 0 && end !== undefined
          ? count + 1
          : count;
      }, 0);
    } finally {
      sliceSpy.mockRestore();
    }

    expect(fullMessagePrefixSlices).toBeLessThan(50);
  });

  it("neutralizes nested markup inside native link labels", () => {
    expect(formatGoogleChatText("[x > y](https://example.com)")).toBe(
      "<https://example.com|x ＞ y>",
    );
    expect(
      formatGoogleChatText("[&#60;https://evil.example&#124;caption&#62;](https://outer.example)"),
    ).toBe("<https://outer.example|＜https://evil.example｜caption＞>");
  });

  it("keeps entity-decoded mention syntax non-active", () => {
    expect(formatGoogleChatText("&#60;users/all&#62;")).toBe("＜users/all＞");
    expect(formatGoogleChatText("&#60;customEmojis/123&#62;")).toBe("＜customEmojis/123＞");
  });

  it("neutralizes target-only delimiter pairs left plain by CommonMark", () => {
    expect(formatGoogleChatText("~approximate~ and snake_case_more")).toBe(
      "～approximate～ and snake＿case＿more",
    );
    expect(formatGoogleChatText("&#126;entity&#126;")).toBe("～entity～");
    expect(formatGoogleChatText("~approximate and ~~gone~~")).toBe("～approximate and ~gone~");
  });

  it("preserves linkified URLs containing delimiter characters", () => {
    expect(formatGoogleChatText("https://example.com/a_b_c")).toBe("https://example.com/a_b_c");
  });

  it("renders self-labeled fallback links once without dropping named link destinations", () => {
    const seed = 0x5231ffbd;
    let state = seed;
    for (const syntax of ["inline", "reference"]) {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      const id = state.toString(36);
      const address = `release_${id}@chat.example`;
      const urlPath = `https://chat.example/release_${id}`;
      const guide = `https://chat.example/guide-${id}`;
      const handbook = `https://docs.example/${id}`;
      for (const { label, href, styled } of [
        { label: urlPath, href: urlPath },
        { label: address, href: `mailto:${address}` },
        { label: guide, href: guide, styled: true },
      ]) {
        const link = syntax === "inline" ? `[${label}](${href})` : `[${label}][release]`;
        const input = `See ${styled ? `**${link}**` : link}, then [**Handbook**](${handbook}).`;
        const definitions = syntax === "reference" ? `\n\n[release]: ${href}` : "";
        const visibleLabel = styled ? `*${label}*` : label;

        expect
          .soft(formatGoogleChatText(input + definitions), `seed=${seed} ${syntax} ${label}`)
          .toBe(`See ${visibleLabel}, then *Handbook* (${handbook}).`);
      }
    }
  });

  it("counts terminal link text when chunking a crossed label", () => {
    const chunks = formatGoogleChatTextChunks(
      "**a**[**b** c](https://example.com) trailing text",
      40,
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => new TextEncoder().encode(chunk).byteLength <= 40)).toBe(true);
    expect(chunks.join(" ").match(/https:\/\/example\.com/g)).toHaveLength(1);
  });

  it("falls back to visually equivalent plain text for unsupported code delimiters", () => {
    expect(formatGoogleChatText("``a ` b``")).toBe("a ｀ b");
    expect(formatGoogleChatText("````\nbefore\n```\nafter\n````")).toBe("before\n｀｀｀\nafter\n");
  });

  it("does not collide with private-use characters in authored text", () => {
    const privateUse = Array.from({ length: 0x1900 }, (_, index) =>
      String.fromCharCode(0xe000 + index),
    ).join("");
    expect(formatGoogleChatText(`${privateUse}\n- item`)).toBe(`${privateUse}\n\n* item`);
  });
});

describe("Google Chat semantic whitespace", () => {
  it.each([
    {
      name: "fenced block after a full default-limit paragraph",
      prefix: "A".repeat(32_000) + "\n\n",
      expected: ["A".repeat(32_000), "\n\n```\n \n```"],
    },
  ])("preserves semantic whitespace: $name", ({ prefix, expected }) => {
    const chunks = formatGoogleChatTextChunks(prefix + "```\n \n```");
    expect(chunks).toEqual(expected);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 32_000)).toBe(true);
  });
});

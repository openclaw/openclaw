import * as markdownSdk from "openclaw/plugin-sdk/text-chunking";
import { describe, expect, it, vi } from "vitest";
import type { RichText } from "./rich-block-model.js";
import { buildTelegramRichMarkdownPlan } from "./rich-message.js";
import { planTelegramTextDeliveryPages } from "./telegram-text-delivery.js";

describe("rich-message span work", () => {
  it("bounds multiline image separator scans after a table", () => {
    const depth = 64;
    const nested =
      "| " +
      "![ ".repeat(depth) +
      "innermost" +
      "|".repeat(depth) +
      "\nlabel" +
      "](https://example.test)".repeat(depth);
    const observer = vi.spyOn(String.prototype, "matchAll");
    try {
      const result = buildTelegramRichMarkdownPlan("A|B\n---|---\n1|2\n\n" + nested);
      expect(result.richMessage.blocks.map((block) => block.type)).toEqual(["table", "paragraph"]);
      expect(result.plainText).toContain("innermost");
      let scanned = 0;
      for (const [index, [pattern]] of observer.mock.calls.entries()) {
        const input = observer.mock.contexts[index];
        if (
          pattern.source === /(?<!\\)\|/u.source &&
          typeof input === "string" &&
          input.includes("innermost")
        ) {
          scanned += input.length;
        }
      }
      expect(scanned).toBeLessThanOrEqual(3 * nested.length);
    } finally {
      observer.mockRestore();
    }
  });

  it("does not rescan nested image descriptions at each depth after a table", () => {
    const depth = 64;
    const nested = "![".repeat(depth) + "x|y" + "](https://example.test)".repeat(depth);
    const observer = vi.spyOn(String.prototype, "matchAll");
    try {
      const result = buildTelegramRichMarkdownPlan("A|B\n---|---\n1|2\n\n" + nested);
      expect(result.richMessage.blocks[0]?.type).toBe("table");
      let scanned = 0;
      for (const [index, [pattern]] of observer.mock.calls.entries()) {
        const input = observer.mock.contexts[index];
        if (pattern.source === "\\|" && typeof input === "string" && input.includes("x|y")) {
          scanned += input.length;
        }
      }
      expect(scanned).toBeLessThanOrEqual(2 * nested.length);
    } finally {
      observer.mockRestore();
    }
  });

  it("parses an unchanged code-mode table once", () => {
    const parse = vi.spyOn(markdownSdk, "markdownToIRWithMeta");
    try {
      const result = buildTelegramRichMarkdownPlan("A|B\n---|---\n1|2", { tableMode: "code" });
      expect(result.richMessage.blocks[0]?.type).toBe("pre");
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("does not probe for a table in a single line of prose", () => {
    const parse = vi.spyOn(markdownSdk, "markdownToIRWithMeta");
    try {
      expect(buildTelegramRichMarkdownPlan("x | y").plainText).toBe("x | y");
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("bounds line ranges copied for nested HTML outside a table", () => {
    const depth = 128;
    const source =
      "A|B\n---|---\n1|2\n\n" + "<b>\n".repeat(depth) + "Body\n" + "</b>\n".repeat(depth);
    const slice = Array.prototype.slice;
    let copied = 0;
    const observer = vi.spyOn(Array.prototype, "slice").mockImplementation(function (
      this: unknown[],
      start,
      end,
    ) {
      const result = slice.call(this, start, end);
      if (this[0] === "A|B" && this[1] === "---|---") {
        copied += result.length;
      }
      return result;
    });
    try {
      const result = buildTelegramRichMarkdownPlan(source);
      expect(result.richMessage.blocks[0]?.type).toBe("table");
      expect(result.plainText).toContain("Body");
      expect(copied).toBeLessThanOrEqual(8 * depth);
    } finally {
      observer.mockRestore();
    }
  });

  it("separates repeated tables without one full reparse per table", () => {
    const count = 32;
    const source = "A|B\n---|---\n1|2\nTail\n".repeat(count);
    const parse = vi.spyOn(markdownSdk, "markdownToIRWithMeta");
    try {
      const { blocks } = buildTelegramRichMarkdownPlan(source).richMessage;
      expect(blocks.map((block) => block.type)).toEqual(
        Array.from({ length: count }, () => ["table", "paragraph"]).flat(),
      );
      expect(parse.mock.calls.length).toBeGreaterThan(0);
      expect(parse.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    { name: "Markdown", open: "**", close: "**" },
    { name: "HTML", open: "<b>", close: "</b>" },
  ])("expires short spans inside a continuing $name wrapper", ({ open, close }) => {
    const count = 512;
    const words = Array.from({ length: count }, (_, index) => `word${index}`);
    const markdown = `${open}${words.map((word) => `_${word}_`).join(" ")} tail${close}`;
    const plainText = `${words.join(" ")} tail`;
    const text: RichText[] = words.flatMap((word, index) => [
      { type: "italic" as const, text: word },
      index === count - 1 ? " tail" : " ",
    ]);
    const richMessage = {
      blocks: [{ type: "paragraph" as const, text: { type: "bold" as const, text } }],
      skip_entity_detection: true,
    };
    let endReads = 0;
    let observedSpans = 0;
    const sort = Array.prototype.sort;
    const observer = vi.spyOn(Array.prototype, "sort").mockImplementation(function (
      this: unknown[],
      compare,
    ) {
      const result = sort.call(this, compare);
      if (
        this.length !== count + 1 ||
        !this.every(
          (span): span is { kind: "style" | "html"; start: number; end: number } =>
            typeof span === "object" &&
            span !== null &&
            "kind" in span &&
            (span.kind === "style" || span.kind === "html") &&
            "start" in span &&
            typeof span.start === "number" &&
            "end" in span &&
            typeof span.end === "number",
        )
      ) {
        return result;
      }
      for (const span of this) {
        const end = span.end;
        observedSpans += 1;
        Object.defineProperty(span, "end", {
          configurable: true,
          enumerable: true,
          get: () => {
            endReads += 1;
            return end;
          },
        });
      }
      return result;
    });
    try {
      expect(buildTelegramRichMarkdownPlan(markdown, { skipEntityDetection: true })).toEqual({
        richMessage,
        plainText,
        degradationReasons: [],
      });
      expect(
        planTelegramTextDeliveryPages({
          text: markdown,
          maxChars: 32_768,
          richMessages: true,
          skipEntityDetection: true,
        }),
      ).toEqual([
        {
          richMessage,
          plainText,
          sourceText: plainText,
          sourceTextMode: "markdown",
          degradationReasons: [],
        },
      ]);
      expect(observedSpans).toBe(2 * (count + 1));
      expect(endReads).toBeLessThanOrEqual(32 * (count + 1));
    } finally {
      observer.mockRestore();
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  EmojiTargetResolver,
  emojiForShortcode,
  suggestEmoji,
  suggestRankedEmoji,
} from "./emoji-shortcodes.js";

describe("emoji-shortcodes", () => {
  it("resolves known shortcodes and rejects unknown or prototype keys", () => {
    expect(emojiForShortcode("heart")).toBe("❤️");
    expect(emojiForShortcode("+1")).toBe("👍");
    expect(emojiForShortcode("x")).toBe("❌");
    expect(emojiForShortcode("not_a_real_emoji")).toBeUndefined();
    expect(emojiForShortcode("toString")).toBeUndefined();
    expect(emojiForShortcode("__proto__")).toBeUndefined();
  });

  it("ranks exact, shorter prefix, and word-segment matches for suggestRankedEmoji", () => {
    const heartMatches = suggestRankedEmoji("hea", 6);
    expect(heartMatches[0]).toBe("heart");
    expect(heartMatches).toContain("headphones");

    const checkMatches = suggestRankedEmoji("check", 6);
    expect(checkMatches[0]).toBe("checkered_flag");
    expect(checkMatches).toContain("white_check_mark");
    expect(checkMatches).toContain("heavy_check_mark");

    expect(suggestRankedEmoji("check_mark", 5)).toContain("white_check_mark");
    expect(suggestRankedEmoji("salute", 5)).toContain("vulcan_salute");
    expect(suggestRankedEmoji("peek", 5)).toContain("face_with_peeking_eye");
    expect(suggestEmoji("hea", 5)).toEqual([
      "headphones",
      "headstone",
      "health_worker",
      "hear_no_evil",
      "heard_mcdonald_islands",
    ]);
  });

  it("matches valid boundaries and skips literal markdown, URL, and command contexts", () => {
    const resolver = new EmojiTargetResolver({ allowSegmentMatch: true });

    expect(resolver.find(":heart", 6)).toEqual({ start: 0, end: 6, query: "heart" });
    expect(resolver.find("hi :heart world", 9)).toEqual({ start: 3, end: 9, query: "heart" });
    expect(resolver.find("(:heart)", 7)).toEqual({ start: 1, end: 7, query: "heart" });
    expect(resolver.find("hi :hea: world", 7)).toEqual({ start: 3, end: 8, query: "hea" });
    expect(resolver.find("line 1\n:heart", 13)).toEqual({ start: 7, end: 13, query: "heart" });
    expect(resolver.find("```\ncode\n```\n:heart", 19)).toEqual({
      start: 13,
      end: 19,
      query: "heart",
    });
    expect(resolver.find("> :heart", 8)).toEqual({ start: 2, end: 8, query: "heart" });
    expect(resolver.find("> - :heart", 10)).toEqual({ start: 4, end: 10, query: "heart" });
    expect(resolver.find("> ~~~\n> code\n> ~~~\n> :heart", 27)).toEqual({
      start: 21,
      end: 27,
      query: "heart",
    });
    expect(resolver.find("> ~~~\n:heart", 12)).toEqual({ start: 6, end: 12, query: "heart" });
    expect(resolver.find("Use `code` :heart", 17)).toEqual({ start: 11, end: 17, query: "heart" });
    expect(resolver.find("😄:heart", 8)).toEqual({ start: 2, end: 8, query: "heart" });
    expect(resolver.find("See <o'brien@example.com> :heart", 32)).toEqual({
      start: 26,
      end: 32,
      query: "heart",
    });
    expect(resolver.find("Use \\`literal :heart", 20)).toEqual({
      start: 14,
      end: 20,
      query: "heart",
    });

    const literalCases = [
      "word:heart",
      "foo::heart",
      "\\:heart",
      "/session :heart",
      "!echo :heart",
      "`:heart`",
      "`multi\n:heart`",
      "```\n:heart",
      "~~~\n:heart",
      "    :heart",
      "> ~~~\n> :heart",
      "> ```\n> :heart",
      "> > ~~~\n> > :heart",
      ">     :heart",
      "> -     :heart",
      "- ```\n  :heart",
      "../page?emoji=:heart",
      "[x](foo(bar)(:heart",
      "[link](https://example.com/:heart)",
      "https://example.com/:heart",
      "www.example.com/:heart",
    ];
    for (const input of literalCases) {
      const caret = input.indexOf("heart") + "heart".length;
      expect(resolver.find(input, caret), input).toBeNull();
    }
  });
});

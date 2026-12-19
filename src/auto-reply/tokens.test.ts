import { describe, it, expect } from "vitest";
import { isInternalFormattingArtifact, isSilentReplyText, isWrappedSilentReplyText } from "./tokens.js";

describe("isInternalFormattingArtifact", () => {
  it("matches Harmony channel markers (#88128)", () => {
    expect(isInternalFormattingArtifact("  <channel|>  ")).toBe(true);
    expect(isInternalFormattingArtifact("<channel|answer>")).toBe(true);
    expect(isInternalFormattingArtifact("<lane|reasoning>")).toBe(true);
    expect(isInternalFormattingArtifact("<|>")).toBe(true);
    expect(isInternalFormattingArtifact("<|channel|>")).toBe(true);
    expect(isInternalFormattingArtifact("set-thought <lane|reasoning>")).toBe(true);
  });

  it("matches box-drawing HR separators (#88128)", () => {
    expect(isInternalFormattingArtifact("  ───  ")).toBe(true);
  });

  it("returns false for undefined/empty", () => {
    expect(isInternalFormattingArtifact(undefined)).toBe(false);
    expect(isInternalFormattingArtifact("")).toBe(false);
  });

  it("returns false for text that merely contains an artifact pattern", () => {
    expect(isInternalFormattingArtifact("Here are the options:\n───\n1. Option A")).toBe(false);
    expect(isInternalFormattingArtifact("Use <channel|> in your config.")).toBe(false);
    expect(isInternalFormattingArtifact("The set-thought mechanism works like this...")).toBe(
      false,
    );
  });
});

describe("isWrappedSilentReplyText", () => {
  it.each([
    ["the bare token", "NO_REPLY"],
    ["markdown emphasis", "**NO_REPLY**"],
    ["underscore emphasis", "_NO_REPLY_"],
    ["strikethrough", "~~NO_REPLY~~"],
    ["a blockquote line", "> NO_REPLY"],
    ['ASCII double quotes', '"NO_REPLY"'],
    ["ASCII single quotes", "'NO_REPLY'"],
    ["curly quotes", "\u201CNO_REPLY\u201D"],
    ["parentheses", "(NO_REPLY)"],
    ["square brackets", "[NO_REPLY]"],
    ["curly braces", "{NO_REPLY}"],
    ["guillemets", "\u00ABNO_REPLY\u00BB"],
    ["CJK brackets", "\u3010NO_REPLY\u3011"],
    ["a bold tag", "<b>NO_REPLY</b>"],
    ["a paired reminder tag", "<system-reminder>NO_REPLY</system-reminder>"],
    ["trailing punctuation", "NO_REPLY."],
    ["emphasis with punctuation", "**NO_REPLY**."],
    ["nested wrappers", '"**NO_REPLY**"'],
    ["blockquote over emphasis", "> **NO_REPLY**"],
    ["nested pairs", '"[NO_REPLY]"'],
    ["bang punctuation", "!!!NO_REPLY!!!"],
    ["nested tags", "<i><b>NO_REPLY</b></i>"],
    ["blank lines around", "\n\n NO_REPLY \n\n"],
    ["mixed case", "**no_reply**"],
  ])("folds %s down to the silent token", (_name, text) => {
    expect(isWrappedSilentReplyText(text)).toBe(true);
  });

  it.each([
    ["prose that mentions the word", "Mention NO_REPLY in prose."],
    ["prose before the token", "the answer is NO_REPLY"],
    ["a token used mid-sentence", "NO_REPLY is a token."],
    ["a reply that rejects the token", "I said **NO_REPLY** already."],
    ["emphasis with extra words", "**NO_REPLY extra**"],
    ["stacked token lines", "NO_REPLY\nNO_REPLY"],
    ["prose above the token", "First line.\nNO_REPLY"],
    ["prose below a wrapped token", "NO_REPLY\nsecond line"],
    ["a backtick code wrapper", "`NO_REPLY`"],
    ["a fenced code block", "```\nNO_REPLY\n```"],
    ["a longer word", "NO_REPLY_OK"],
    ["a wrapped longer word", '"NO_REPLYING"'],
    ["a quoted phrase containing it", '"the NO_REPLY rule"'],
    ["an unclosed opening tag", "<b>NO_REPLY"],
    ["an unclosed closing tag", "NO_REPLY</b>"],
    ["undefined", undefined],
    ["an empty string", ""],
  ])("leaves %s visible", (_name, text) => {
    expect(isWrappedSilentReplyText(text)).toBe(false);
  });

  it("never folds text whose remainder is prose", () => {
    // Unwrap is whole-line only: leftover words keep the reply visible even when
    // the line begins and ends with wrapper characters.
    expect(isWrappedSilentReplyText("*(see NO_REPLY below)*")).toBe(false);
  });

  it("agrees with the exact predicate on the bare token", () => {
    expect(isWrappedSilentReplyText("NO_REPLY")).toBe(isSilentReplyText("NO_REPLY"));
    expect(isWrappedSilentReplyText("*NO_REPLY*")).toBe(true);
    expect(isSilentReplyText("*NO_REPLY*")).toBe(false);
  });
});

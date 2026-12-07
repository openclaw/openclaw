import { describe, expect, it } from "vitest";
import {
  CODE_HEAVY_SPOKEN_FALLBACK,
  isCodeHeavySpeechText,
  normalizeSpeechText,
  prepareTalkSpeechText,
} from "./speech-text.js";

describe("speech text normalization", () => {
  it("normalizes short Markdown within both budgets", () => {
    expect(prepareTalkSpeechText("**Hello**", 5, 32)).toEqual({ text: "Hello" });
  });

  it("returns a controlled error instead of parsing a source over budget", () => {
    expect(prepareTalkSpeechText("```\ncode\n```", 5, 8)).toEqual({
      error: "Talk Markdown exceeds the speech projection budget",
    });
  });

  it("returns a controlled error if projecting an in-budget table would exceed the budget", () => {
    const table = "ID|Temperature\n---|---\nA|1\nB|2\nC|3";
    expect(prepareTalkSpeechText(table, 5, 128)).toEqual({
      error: "Talk Markdown exceeds the speech projection budget",
    });
  });

  it("falls back when fenced code is at least half of the reply", () => {
    const input = `Brief note.

\`\`\`ts
export function renderAnswer() {
  return "most of this reply is code";
}
\`\`\``;

    expect(isCodeHeavySpeechText(input)).toBe(true);
    expect(normalizeSpeechText(input)).not.toBe(CODE_HEAVY_SPOKEN_FALLBACK);
  });
});

import { describe, expect, it } from "vitest";
import { RepetitionWatch } from "./repetition-guard.js";
import {
  recordedPhraseLoop,
  recordedVariedLoopTail,
  variedRows,
} from "./repetition-guard.test-fixtures.js";

function firstStop(text: string, width = 32): number | undefined {
  const watch = new RepetitionWatch();
  for (let offset = 0; offset < text.length; offset += width) {
    if (watch.feed(text.slice(offset, offset + width))) {
      return Math.min(offset + width, text.length);
    }
  }
  return undefined;
}

describe("RepetitionWatch", () => {
  it("stops the recorded phrase loop only after substantial output", () => {
    const watch = new RepetitionWatch();
    expect(watch.feed(recordedPhraseLoop.slice(0, 15_999))).toBe(false);
    expect(watch.feed(recordedPhraseLoop.slice(15_999, 16_000))).toBe(true);
    expect(watch.feed("")).toBe(true);
  });

  it.each([1, 7, 32, 4096, 100_000])("finds the loop with %i-character chunks", (width) => {
    expect(firstStop(recordedPhraseLoop, width)).toBe(
      Math.min(Math.ceil(16_000 / width) * width, recordedPhraseLoop.length),
    );
  });

  it("detects repeated varying lines without requiring one line to dominate", () => {
    expect(firstStop(recordedVariedLoopTail.repeat(12))).toBe(16_000);
  });

  it("detects long exact periods with few copies of each short window", () => {
    const period = Array.from({ length: 500 }, (_, index) => `${index.toString(36)}:`).join("");
    expect(firstStop(period.repeat(20))).toBe(16_000);
  });

  it("keeps similar but distinct numbered rows", () => {
    expect(firstStop(variedRows)).toBeUndefined();
  });

  it("does not treat overlapping windows as majority coverage", () => {
    const unique = Array.from({ length: 5000 }, (_, index) => `${index.toString(36)}:`)
      .join("")
      .slice(0, 12_000);
    expect(firstStop(unique + " Done, I will output it.".repeat(170))).toBeUndefined();
  });

  it.each([
    ["newlines", "\n", 1],
    ["spaces", " ", 7],
    ["indented blank lines", "\n    ", 32],
  ])("stops a block that only grows %s at 4,096 whitespace characters", (_name, unit, width) => {
    const prefix = "Checking the status.";
    const text = prefix + unit.repeat(20_000);
    const stop = Math.ceil((prefix.length + 4096) / width) * width;
    expect(firstStop(text, width)).toBe(stop);
    expect(firstStop(text, text.length)).toBe(text.length);
  });

  it("keeps padded table rows and a whitespace run just below the limit", () => {
    const row = `| ${"a".repeat(20)}${" ".repeat(1317)} | b |\n`;
    expect(firstStop(row.repeat(5) + "end" + " ".repeat(4095) + "done", 1)).toBeUndefined();
  });

  it("eventually detects a loop after a long varied prefix", () => {
    const prefix = variedRows.repeat(8);
    const watch = new RepetitionWatch();
    expect(watch.feed(prefix)).toBe(false);
    expect(watch.feed(recordedPhraseLoop.repeat(10))).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { RepetitionWatch } from "./repetition-guard.js";
import {
  distinctRecordOutputs,
  irregularLineMixture,
  irregularPhraseLoop,
  recordedPhraseLoop,
  recordedVariedLoopTail,
  variedRows,
} from "./repetition-guard.test-fixtures.js";

function firstStop(
  text: string,
  width = 32,
  mode: "standard" | "aggressive" = "standard",
): number | undefined {
  const watch = new RepetitionWatch(mode);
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
    expect(firstStop(text, width, "aggressive")).toBe(stop);
    expect(firstStop(text, text.length)).toBe(text.length);
  });

  it("keeps padded table rows and a whitespace run just below the limit", () => {
    const row = `| ${"a".repeat(20)}${" ".repeat(1317)} | b |\n`;
    expect(firstStop(row.repeat(5) + "end" + " ".repeat(4095) + "done", 1)).toBeUndefined();
  });

  it.each([16, 64, 1024])(
    "stops opted-in irregular mixtures across %i-character chunks",
    (width) => {
      expect(firstStop(irregularPhraseLoop, width, "aggressive")).toBe(
        Math.ceil(16_000 / width) * width,
      );
    },
  );

  it("detects an opted-in mixture after a varied prefix leaves the rolling tail", () => {
    expect(firstStop(variedRows + "\n" + irregularPhraseLoop, 1024, "aggressive")).toBe(128_000);
  });

  it.each([
    { boundary: "\n", stopped: undefined },
    { boundary: "\r", stopped: undefined },
    { boundary: "x", stopped: 128_000 },
  ])("counts complete lines at rolling boundary %j", ({ boundary, stopped }) => {
    const prefix = variedRows.repeat(3).slice(0, 63_999) + boundary;
    const tail = ("Unique transition.\n" + irregularPhraseLoop).slice(0, 64_000);
    expect(firstStop(prefix + tail, 1024, "aggressive")).toBe(stopped);
  });

  it.each(distinctRecordOutputs)("keeps distinct records in aggressive mode: $name", ({ text }) => {
    expect(firstStop(text, 1024, "aggressive")).toBeUndefined();
  });

  it("does not count indentation as repeated content coverage", () => {
    const padded = irregularPhraseLoop
      .split("\n")
      .map((line) => " ".repeat(20) + line)
      .join("\n");
    expect(firstStop(padded, 1024, "aggressive")).toBeUndefined();
  });

  it("only aggregates intentional low-cardinality data when explicitly opted in", () => {
    const rows = [1, 2, 4, 8].flatMap((value) => [`${value},high risk`, `${value},low risk`]);
    const text = irregularLineMixture(6000, rows);
    expect(firstStop(text)).toBeUndefined();
    expect(firstStop(text, 32, "aggressive")).toBe(16_000);
  });

  it("eventually detects a loop after a long varied prefix", () => {
    const prefix = variedRows.repeat(8);
    const watch = new RepetitionWatch();
    expect(watch.feed(prefix)).toBe(false);
    expect(watch.feed(recordedPhraseLoop.repeat(10))).toBe(true);
  });
});

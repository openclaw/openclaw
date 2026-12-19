import { expect, it } from "vitest";
import { isNextSessionTranscriptWatermark } from "./session-transcript-context-version.js";

it("requires exactly one new event in the same transcript generation", () => {
  const before = { generation: "first", maxSeq: 5 };
  const next = { generation: "first", maxSeq: 6 };
  expect(isNextSessionTranscriptWatermark(before, next)).toBe(true);
  expect(isNextSessionTranscriptWatermark(before, { ...next, generation: "replacement" })).toBe(
    false,
  );
  expect(isNextSessionTranscriptWatermark(before, before)).toBe(false);
  expect(isNextSessionTranscriptWatermark(before, { ...next, maxSeq: 7 })).toBe(false);
  expect(isNextSessionTranscriptWatermark(before, null)).toBe(false);
  expect(
    isNextSessionTranscriptWatermark({ ...before, maxSeq: null }, { ...next, maxSeq: 1 }),
  ).toBe(false);
});

import { expect, it } from "vitest";
import {
  continuesSessionTranscriptContextVersion,
  isNextSessionTranscriptWatermark,
} from "./session-transcript-context-version.js";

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

it("continues a view across appends but not across a rewrite or an older read", () => {
  const before = { generation: "first", rawSeq: 5, updatedAt: 1 };
  expect(continuesSessionTranscriptContextVersion(before, before)).toBe(true);
  expect(continuesSessionTranscriptContextVersion(before, { ...before, rawSeq: 9 })).toBe(true);
  expect(continuesSessionTranscriptContextVersion(before, { ...before, rawSeq: 4 })).toBe(false);
  expect(
    continuesSessionTranscriptContextVersion(before, { ...before, generation: "second" }),
  ).toBe(false);
  expect(continuesSessionTranscriptContextVersion(undefined, before)).toBe(false);
  const migrated = { generation: null, rawSeq: 5, updatedAt: null };
  expect(continuesSessionTranscriptContextVersion(migrated, migrated)).toBe(true);
});

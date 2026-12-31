import { expect, it } from "vitest";
import {
  continuesSessionTranscriptSelection,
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

it("continues a view across appends but not across a rewrite, a move or an older read", () => {
  const version = { generation: "first", rawSeq: 5, updatedAt: 1 };
  const before = { version, lastEntryId: "last" };
  const continues = (change: Partial<typeof version>, activeLeafEntryId: string | null = "last") =>
    continuesSessionTranscriptSelection(before, {
      version: { ...version, ...change },
      activeLeafEntryId,
    });
  expect(continues({})).toBe(true);
  expect(continues({ rawSeq: 9 })).toBe(true);
  expect(continues({ rawSeq: 4 })).toBe(false);
  expect(continues({ generation: "second" })).toBe(false);
  expect(continues({}, "other")).toBe(false);
  expect(continues({}, null)).toBe(false);
  const read = { version, activeLeafEntryId: "last" };
  expect(continuesSessionTranscriptSelection({ ...before, version: undefined }, read)).toBe(false);
  const migrated = { generation: null, rawSeq: 5, updatedAt: null };
  expect(
    continuesSessionTranscriptSelection(
      { version: migrated, lastEntryId: null },
      { version: migrated, activeLeafEntryId: null },
    ),
  ).toBe(true);
});

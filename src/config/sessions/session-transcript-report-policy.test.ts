import { expect, it } from "vitest";
import {
  CODE_MODE_STORE_CUSTOM_TYPE,
  collectCodeModeStoreWrites,
} from "../../agents/code-mode-session-store-replay.js";
import { projectSessionTranscriptReportFacts } from "./session-transcript-report-facts.js";
import { TranscriptReportNavigation } from "./session-transcript-report-policy.js";

it("replays report navigation on the selected side of an undone reset", () => {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const navigation = new TranscriptReportNavigation(
    [
      { type: "message", id: "first", parentId: null, message: { role: "user", content: "First" } },
      { type: "reset", id: "boundary", parentId: "first", reason: "reset" },
      {
        type: "message",
        id: "later",
        parentId: "boundary",
        message: { role: "user", content: "Later" },
      },
      { type: "leaf", id: "undo", parentId: "later", targetId: "first", undoResetId: "boundary" },
    ].map((entry, seq) => ({
      seq,
      facts: projectSessionTranscriptReportFacts({ ...entry, timestamp }),
    })),
  );
  expect(navigation.facts().path.map(({ id }) => id)).toEqual(["first"]);
});

it("folds each historical store snapshot before reading the next payload", () => {
  const navigation = new TranscriptReportNavigation(
    Array.from({ length: 3 }, (_, seq) => ({
      seq,
      facts: {
        kind: "canonical" as const,
        hasParentId: true,
        entry: {
          type: "custom" as const,
          id: `store-${seq}`,
          parentId: seq ? `store-${seq - 1}` : null,
        },
      },
    })),
  );
  let read = 0;
  let folded = 0;
  const entries = navigation.readCustomBranch("store-2", CODE_MODE_STORE_CUSTOM_TYPE, (seq) => {
    // Eagerly retaining all decoded snapshots can exhaust a long session's worker.
    expect(folded).toBe(read);
    read++;
    return {
      type: "custom",
      customType: CODE_MODE_STORE_CUSTOM_TYPE,
      get data() {
        folded = read;
        return { set: { key: seq }, delete: [], networkContent: { key: true } };
      },
    };
  });
  expect(entries).toBeDefined();
  expect(collectCodeModeStoreWrites(entries!)).toEqual(
    new Map([["key", { value: 2, networkContent: true }]]),
  );
  expect(read).toBe(3);
  expect(folded).toBe(3);
});

import { expect, it } from "vitest";
import {
  preserveSqliteSameKeySessionRolloverLineage,
  resolveSessionHistoryStart,
} from "./session-entry-lineage.js";
import type { SessionEntry } from "./types.js";

it("keeps a chat's history start across transcript rotations but not across recreation", () => {
  const sessionKey = "agent:main:work";
  const created: SessionEntry = { sessionId: "first", updatedAt: 1, createdAt: 1 };
  let current = created;
  for (const sessionId of ["compacted", "rolled-over"]) {
    current = preserveSqliteSameKeySessionRolloverLineage({
      next: { ...current, sessionId },
      previous: current,
      sessionKey,
    });
  }
  const recreated: SessionEntry = { sessionId: "replacement", updatedAt: 1, createdAt: 1 };
  expect(resolveSessionHistoryStart(current)).toBe(resolveSessionHistoryStart(created));
  expect(resolveSessionHistoryStart(recreated)).not.toBe(resolveSessionHistoryStart(created));
  expect(resolveSessionHistoryStart(created)).not.toContain("first");
});

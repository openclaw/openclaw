import { expect, it } from "vitest";
import { create, type Row } from "./session-row-projection-record.js";
import { createSessionRowProjectionRevisions } from "./session-row-projection-revisions.js";

function fixture(fields: Partial<NonNullable<Row["entry"]>> = {}) {
  const target = {
    key: "agent:main:example",
    agentId: "main",
    storeTarget: { agentId: "main", storePath: "/synthetic/main.sqlite" },
  };
  const entry = { sessionId: "example", updatedAt: 1, ...fields };
  const row = { ...create(target, entry), entry };
  const revisions = createSessionRowProjectionRevisions(new Map(), new Map());
  revisions.replace(undefined, row);
  return { row, revisions };
}

it("retires disclosure for a parents-only replacement without resetting selection", () => {
  const { row, revisions } = fixture();
  const disclosure = revisions.disclosure();
  const selection = revisions.selection();
  revisions.replace(row, { ...row, parents: new Set(["agent:main:controller"]) });
  expect(revisions.disclosure()).not.toBe(disclosure);
  expect(revisions.selection()).toBe(selection);
});

it("retires disclosure when an archive commits a new audience and when selection acquires it", () => {
  const { row, revisions } = fixture({ archivedAt: 1, chatType: "direct" });
  const storedEntry = { ...row.entry, chatType: "channel" as const };
  const pending = {
    ...row,
    storedEntry,
    sharingEntry: storedEntry,
    entryAcquisitionPending: true as const,
  };
  const beforeCommit = revisions.disclosure();
  revisions.replace(row, pending);
  const beforeAcquisition = revisions.disclosure();
  expect(beforeAcquisition).not.toBe(beforeCommit);
  revisions.replace(pending, {
    ...pending,
    entry: storedEntry,
    entryAcquisitionPending: undefined,
  });
  expect(revisions.disclosure()).not.toBe(beforeAcquisition);
});

it("retains disclosure for time, display and writer progress with the same audience", () => {
  const { row, revisions } = fixture({ chatType: "direct" });
  const disclosure = revisions.disclosure();
  const entry = { ...row.entry, updatedAt: 2, label: "Renamed", activeWriterRunId: "next" };
  revisions.replace(row, { ...row, entry, storedEntry: entry, sharingEntry: entry });
  expect(revisions.disclosure()).toBe(disclosure);
});

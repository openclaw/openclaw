import { expect, it, vi } from "vitest";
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
  const readSubagentRuns = vi.fn(() => undefined);
  const revisions = createSessionRowProjectionRevisions(new Map(), new Map(), readSubagentRuns);
  revisions.replace(undefined, row);
  return { row, revisions, readSubagentRuns };
}

it("checks audience changes only while a disclosure revision can be reused", () => {
  const { row, revisions, readSubagentRuns } = fixture();
  const entry = { ...row.entry, parentSessionKey: "agent:main:parent" };
  const child = { ...row, entry, storedEntry: entry, sharingEntry: entry };
  revisions.replace(row, child);
  expect(readSubagentRuns).not.toHaveBeenCalled();

  const disclosure = revisions.disclosure();
  revisions.replace(child, row);
  expect(readSubagentRuns).toHaveBeenCalledOnce();

  revisions.replace(row, child);
  expect(readSubagentRuns).toHaveBeenCalledOnce();
  expect(revisions.disclosure()).not.toBe(disclosure);
});

it("retires disclosure for a parents-only replacement without resetting selection", () => {
  const { row, revisions } = fixture();
  const disclosure = revisions.disclosure();
  const selection = revisions.selection();
  revisions.replace(row, { ...row, parents: new Set(["agent:main:controller"]) });
  expect(revisions.disclosure()).not.toBe(disclosure);
  expect(revisions.selection()).toBe(selection);
});

it.each([
  ["chat audience widens", "draft", { chatType: "channel" }, true],
  ["visibility narrows", "shared", { visibility: "draft" }, true],
  [
    "display and writer progress",
    "shared",
    { updatedAt: 2, label: "Renamed", activeWriterRunId: "next" },
    false,
  ],
] as const)("compares deferred archive access: %s", (_change, visibility, fields, retires) => {
  const { row, revisions } = fixture({ archivedAt: 1, chatType: "direct", visibility });
  const storedEntry = { ...row.entry, ...fields };
  const pending = {
    ...row,
    storedEntry,
    sharingEntry: storedEntry,
    entryAcquisitionPending: true as const,
  };
  const beforeCommit = revisions.disclosure();
  revisions.replace(row, pending);
  const beforeAcquisition = revisions.disclosure();
  revisions.replace(pending, {
    ...pending,
    entry: storedEntry,
    entryAcquisitionPending: undefined,
  });
  expect(beforeAcquisition !== beforeCommit).toBe(retires);
  expect(revisions.disclosure() !== beforeAcquisition).toBe(retires);
});

it("retires disclosure only on a change in compact access availability", () => {
  const { row, revisions } = fixture();
  const available = revisions.disclosure();
  const missing = { ...row, sharingEntry: undefined };
  revisions.replace(row, missing);
  const unavailable = revisions.disclosure();
  expect(unavailable).not.toBe(available);
  const stillMissing = { ...missing };
  revisions.replace(missing, stillMissing);
  expect(revisions.disclosure()).toBe(unavailable);
  revisions.replace(stillMissing, row);
  expect(revisions.disclosure()).not.toBe(unavailable);
});

it("retains disclosure for time, display and writer progress with the same audience", () => {
  const { row, revisions } = fixture({ chatType: "direct" });
  const disclosure = revisions.disclosure();
  const entry = { ...row.entry, updatedAt: 2, label: "Renamed", activeWriterRunId: "next" };
  revisions.replace(row, { ...row, entry, storedEntry: entry, sharingEntry: entry });
  expect(revisions.disclosure()).toBe(disclosure);
});

import { expect, it } from "vitest";
import {
  CODE_MODE_STORE_CUSTOM_TYPE,
  collectCodeModeStoreWrites,
} from "../../agents/code-mode-session-store-replay.js";
import { projectSessionTranscriptReportFacts } from "./session-transcript-report-facts.js";
import {
  isContextExcludedForeignFailureReceipt,
  selectTranscriptReport,
  TranscriptReportNavigation,
} from "./session-transcript-report-policy.js";
import { messageEvent } from "./transcript-message.test-support.js";

it("recognizes only an excluded failure receipt attributed to a different run", () => {
  const receipt = {
    type: "custom_message",
    customType: "run-failed-before-reply",
    id: "receipt",
    parentId: "input",
    timestamp: "2026-12-15T01:00:00.000Z",
    content: "Request failed",
    display: true,
    excludeFromContext: true,
    details: { runId: "other-run" },
  } as const;
  expect(isContextExcludedForeignFailureReceipt(receipt, "current-run")).toBe(true);
  expect(isContextExcludedForeignFailureReceipt(receipt, "other-run")).toBe(false);
  const padded = { ...receipt, details: { runId: "current-run " } };
  expect(isContextExcludedForeignFailureReceipt(padded, "current-run ")).toBe(false);
  expect(isContextExcludedForeignFailureReceipt(padded, "current-run")).toBe(true);
  expect(isContextExcludedForeignFailureReceipt({ ...receipt, details: {} }, "current-run")).toBe(
    false,
  );
  expect(
    isContextExcludedForeignFailureReceipt(
      { ...receipt, excludeFromContext: undefined },
      "current-run",
    ),
  ).toBe(false);
  expect(
    isContextExcludedForeignFailureReceipt(
      { ...receipt, customType: "other-notice" },
      "current-run",
    ),
  ).toBe(false);
});

it("selects the matching report on the active branch without rereading other decoded results", () => {
  const rows = [
    { id: "first", parentId: null, runId: "a" },
    { id: "other-branch", parentId: "first", runId: "a" },
    { id: "sibling", parentId: "first", runId: "b" },
  ].map(({ id, parentId, runId }) => ({
    type: "custom_message",
    id,
    parentId,
    timestamp: "2026-12-15T01:00:00.000Z",
    customType: "status",
    content: id,
    display: false,
    details: { runId },
  }));
  const navigation = new TranscriptReportNavigation(
    rows.map((event, seq) => ({ seq, event, facts: projectSessionTranscriptReportFacts(event) })),
  );
  const reads: number[] = [];
  const select = (customRunId?: string) =>
    selectTranscriptReport(
      navigation.facts(),
      (seq) => {
        reads.push(seq);
        return rows[seq];
      },
      { kind: "custom", customTypes: ["status"], customRunId },
    ).latest;
  expect(select("new")).toBeUndefined();
  expect(reads).toEqual([]);
  expect(select("a")?.content).toBe("first");
  expect(reads).toEqual([0]);
  expect(select()?.content).toBe("sibling");
});

it("keeps branch order without retaining report metadata for custom replay", () => {
  const timestamp = "2026-12-15T01:00:00.000Z";
  const rows = [
    { type: "custom", id: "a", parentId: null, customType: "store" },
    messageEvent("b", "a", { role: "assistant", responseId: "reply", content: "ok", timestamp: 1 }),
    {
      type: "custom_message",
      id: "c",
      parentId: "b",
      customType: "notice",
      content: "saved",
      display: false,
      details: { runId: "run" },
    },
    { type: "custom", id: "d", parentId: "c", customType: "store" },
  ].map((entry, seq) => {
    const event = { ...entry, timestamp };
    return { event, seq, facts: projectSessionTranscriptReportFacts(event) };
  });
  const full = new TranscriptReportNavigation(rows);
  const replay = new TranscriptReportNavigation(rows, "custom-branch");
  expect(replay.customBranchSequences("d")).toEqual([0, 3]);
  expect(replay.customBranchSequences("b")).toEqual([0]);
  const path = replay.getBranch("d");
  expect(path.map((entry) => entry.id)).toEqual(["a", "b", "c", "d"]);
  expect(path[1]).not.toHaveProperty("assistantResponseId");
  expect(path[2]).not.toHaveProperty("customRunId");
  expect(path[2]).not.toHaveProperty("customType");
  expect(path[3]).not.toHaveProperty("timestamp");
  expect(full.getBranch("d")[1]).toMatchObject({ timestamp, assistantResponseId: "reply" });
  expect(full.getBranch("d")[2]).toMatchObject({ customType: "notice", customRunId: "run" });
});

it("snapshots matching custom sequences in branch order before replaying their bodies", () => {
  const rows = [
    { id: "root", parentId: null },
    { id: "sibling", parentId: "root" },
    { id: "selected", parentId: "root" },
    { id: "unrelated", parentId: "selected" },
    { id: "leaf", parentId: "unrelated" },
  ];
  const navigation = new TranscriptReportNavigation(
    rows.map((row, seq) => ({
      seq,
      facts: {
        kind: "canonical" as const,
        hasParentId: true,
        entry: { type: "custom" as const, ...row },
      },
    })),
  );
  const candidates = new Set([4, 2, 1, 0]);
  const sequences = navigation.customBranchSequences("leaf", candidates);
  candidates.clear();
  expect(Array.from(sequences ?? [])).toEqual([0, 2, 4]);
  expect(navigation.customBranchSequences("missing")).toBeUndefined();
  expect(navigation.customBranchSequences(null)).toEqual([]);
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
    new Map([[null, new Map([["key", { value: 2, networkContent: true }]])]]),
  );
  expect(read).toBe(3);
  expect(folded).toBe(3);
});

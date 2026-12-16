import { expect, it } from "vitest";
import {
  CODE_MODE_STORE_CUSTOM_TYPE,
  collectCodeModeStoreWrites,
} from "../../agents/code-mode-session-store-replay.js";
import {
  isContextExcludedForeignFailureReceipt,
  TranscriptReportNavigation,
} from "./session-transcript-report-policy.js";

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

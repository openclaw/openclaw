import { describe, expect, it } from "vitest";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import {
  isOwnedTranscriptPayload,
  markOwnedTranscriptPayload,
} from "../../shared/transcript-payload-ownership.js";
import {
  findLastModelSnapshot,
  isSameModelSnapshot,
  MODEL_SNAPSHOT_CUSTOM_TYPE,
  
  type ModelSnapshotEntry,
} from "./replay-model-snapshot.js";

const snapshot = (data: ModelSnapshotEntry) => ({
  type: "custom",
  customType: MODEL_SNAPSHOT_CUSTOM_TYPE,
  data,
});

describe("model snapshot data scan", () => {
  it("returns the exact last snapshot payload, skipping other and invalid entries", () => {
    const last = freezeJsonSnapshot({ timestamp: 2, provider: "second", modelId: "two" });
    markOwnedTranscriptPayload(last);
    const found = findLastModelSnapshot([
      snapshot({ timestamp: 1, provider: "first" }),
      snapshot(last),
      { type: "custom", customType: "unrelated", data: { timestamp: 9, provider: "ignored" } },
      { type: "custom", customType: MODEL_SNAPSHOT_CUSTOM_TYPE, data: null },
      { type: "custom", customType: MODEL_SNAPSHOT_CUSTOM_TYPE, data: "invalid" },
    ]);
    expect(found).toBe(last);
    expect(isOwnedTranscriptPayload(found!)).toBe(true);
    expect(findLastModelSnapshot([])).toBeNull();
  });

  it("compares only route identity, retaining the existing null/absent/empty equivalence", () => {
    const empty = { timestamp: 1, provider: "", modelApi: "", modelId: "" };
    expect(isSameModelSnapshot(empty, { timestamp: 2, modelApi: null })).toBe(true);
    expect(isSameModelSnapshot(empty, { timestamp: 1, provider: "other" })).toBe(false);
    expect(isSameModelSnapshot(empty, { timestamp: 1, modelApi: "other" })).toBe(false);
    expect(isSameModelSnapshot(empty, { timestamp: 1, modelId: "other" })).toBe(false);
  });
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readAgentMentionSpans } from "./agent-references.ts";
import { normalizeStoredQueueItem, sameQueuedDeliveryVersion } from "./outbox-store-codec.ts";

const entry = (extra: Record<string, unknown> = {}) => ({
  id: "item-1",
  text: "@designer more purple icon for @scyphazoan",
  createdAt: 1,
  ...extra,
});
const spans = [
  { agentId: "designer", start: 0, end: 9 },
  { agentId: "scyphazoan", start: 31, end: 42 },
] as const;

describe("stored agent mentions", () => {
  it("round-trips frozen spans through the outbox codec", () => {
    expect(normalizeStoredQueueItem(entry({ agentMentions: spans }))?.agentMentions).toEqual(spans);
  });

  it("restores spans relative to the trimmed text that was submitted", () => {
    const padded = entry({ text: "  @designer hi  ", agentMentions: [spans[0]] });
    expect(normalizeStoredQueueItem(padded)?.agentMentions).toEqual([spans[0]]);
  });

  it.each([
    ["a mismatched token", [{ agentId: "designer", start: 1, end: 10 }]],
    ["an invalid id", [{ agentId: "Designer", start: 0, end: 9 }]],
    ["overlapping spans", [spans[0], { agentId: "designer", start: 4, end: 13 }]],
    ["unsorted spans", [spans[1], spans[0]]],
    ["more than four", Array.from({ length: 5 }, () => spans[0])],
    ["a non-array", "designer"],
    ["an empty list", []],
  ])("drops %s instead of sending it", (_name, value) => {
    expect(
      normalizeStoredQueueItem(entry({ agentMentions: value }))?.agentMentions,
    ).toBeUndefined();
  });

  it("treats different spans as a different delivery version", () => {
    const base = normalizeStoredQueueItem(entry({ agentMentions: spans }))!;
    expect(sameQueuedDeliveryVersion(base, { ...base })).toBe(true);
    expect(sameQueuedDeliveryVersion(base, { ...base, agentMentions: [spans[0]] })).toBe(false);
    expect(sameQueuedDeliveryVersion(base, { ...base, agentMentions: undefined })).toBe(false);
  });
});

describe("readAgentMentionSpans", () => {
  it("accepts exactly the persisted shape", () => {
    expect(
      readAgentMentionSpans("@designer hi", [{ agentId: "designer", start: 0, end: 9 }]),
    ).toEqual([{ agentId: "designer", start: 0, end: 9 }]);
    expect(
      readAgentMentionSpans("@designer hi", [{ agentId: "designer", start: 0, end: 9, extra: 1 }]),
    ).toEqual([{ agentId: "designer", start: 0, end: 9 }]);
    expect(readAgentMentionSpans("@designer hi", [null])).toBeUndefined();
  });
});

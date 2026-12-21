import { describe, expect, it } from "vitest";
import { createActiveSnapshotTracker, createParticipatedThreadTracker } from "./tracking.js";

describe("createParticipatedThreadTracker", () => {
  const nest = "chat/~zod/general";
  it("keeps matching root IDs in separate channels independent", () => {
    const tracker = createParticipatedThreadTracker();
    tracker.add(nest, "1234");
    expect(tracker.has(nest, "1235")).toBe(false);
    expect(tracker.has("chat/~bus/general", "1234")).toBe(false);
    expect(tracker.has(nest, "1234")).toBe(true);
  });
  it("evicts the least recently used thread at the 2,000-thread limit", () => {
    const tracker = createParticipatedThreadTracker();
    tracker.add(nest, "oldest");
    tracker.add(nest, "refreshed");
    tracker.add(nest, "recent");
    Array.from({ length: 1_997 }, (_, i) => tracker.add(nest, `filler-${i}`));

    expect(tracker.has(nest, "refreshed")).toBe(true);
    tracker.add(nest, "newest");

    expect(tracker.has(nest, "oldest")).toBe(false);
    expect(tracker.has(nest, "refreshed")).toBe(true);
    expect(tracker.has(nest, "recent")).toBe(true);
    expect(tracker.has(nest, "newest")).toBe(true);
  });
});

describe("createActiveSnapshotTracker", () => {
  it("forgets processed keys after they leave the active snapshot", () => {
    const tracker = createActiveSnapshotTracker();
    expect(tracker.beginSnapshot(["active", "removed"])).toEqual(new Set(["active", "removed"]));
    tracker.add("active");
    tracker.add("removed");

    tracker.beginSnapshot(["active"]);
    expect(tracker.has("active")).toBe(true);
    expect(tracker.has("removed")).toBe(false);

    tracker.beginSnapshot(["active", "removed"]);
    expect(tracker.has("removed")).toBe(false);
  });

  it("does not mark a key when its operation was rejected", () => {
    const tracker = createActiveSnapshotTracker();
    tracker.addIfAccepted("rejected", false);
    expect(tracker.has("rejected")).toBe(false);
  });

  it("does not impose a count cap on the authoritative active snapshot", () => {
    const tracker = createActiveSnapshotTracker();
    const keys = Array.from({ length: 2_001 }, (_, index) => `invite-${index}`);
    const active = tracker.beginSnapshot(keys);
    for (const key of active) {
      tracker.add(key);
    }

    expect(keys.every((key) => tracker.has(key))).toBe(true);
  });
});

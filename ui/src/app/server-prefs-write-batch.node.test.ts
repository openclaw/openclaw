import { describe, expect, it } from "vitest";
import { rebaseSidebarEntries } from "./server-prefs-write-batch.ts";

describe("rebaseSidebarEntries", () => {
  it("reads desired entries linearly for consecutive additions", () => {
    const additions = Array.from({ length: 256 }, (_, index) => `pin-${index}`);
    let reads = 0;
    const desired = new Proxy(["A", ...additions, "B"], {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) {
          reads += 1;
        }
        return Reflect.get(target, key, receiver);
      },
    });

    const result = rebaseSidebarEntries(["A", "B"], desired, ["A", "R", "B"]);
    expect(result).toEqual(["A", ...additions, "R", "B"]);
    expect(reads).toBeLessThanOrEqual(10 * desired.length);
  });

  it("inserts immediately after a repeated predecessor", () => {
    expect(rebaseSidebarEntries(["A"], ["A", "X", "A", "Y"], ["A"])).toEqual(["A", "Y", "X"]);
  });

  it("anchors leading and trailing additions to the first remote occurrence only", () => {
    expect(rebaseSidebarEntries(["A"], ["X", "Y", "A", "Z"], ["R", "A", "A"])).toEqual([
      "R",
      "X",
      "Y",
      "A",
      "Z",
      "A",
    ]);
  });

  it("reuses an added pin as an anchor without adding it twice", () => {
    expect(rebaseSidebarEntries([], ["X", "Y", "X", "Z"], ["R"])).toEqual(["R", "X", "Z", "Y"]);
  });

  it("prefers a predecessor over a successor even when remote order changed", () => {
    expect(rebaseSidebarEntries(["A", "B"], ["A", "X", "B"], ["B", "R", "A"])).toEqual([
      "B",
      "R",
      "A",
      "X",
    ]);
  });

  it("skips remotely removed anchors and drops locally removed originals", () => {
    expect(rebaseSidebarEntries(["A", "B", "C"], ["X", "A", "C"], ["B", "R", "C"])).toEqual([
      "R",
      "X",
      "C",
    ]);
  });

  it("reorders observed pins including earlier additions around remote-only slots", () => {
    expect(rebaseSidebarEntries(["A"], ["B", "X", "A"], ["A", "R", "B"], true)).toEqual([
      "B",
      "X",
      "R",
      "A",
    ]);
  });
});

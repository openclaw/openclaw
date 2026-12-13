import { expect, it } from "vitest";
import { isDedicatedHeapBoundary } from "../../scripts/perf/team-shape-heap-containment.ts";

// These are kernel-record fixtures, not a running preload.
it("rejects unbounded, shared, nested or unverified memory domains", () => {
  const bound = {
    hardLimit: "256",
    swapLimit: "0",
    members: "17\n",
    descendants: "nr_descendants 0\n",
    outsideHeadroom: 4096,
  };
  expect(isDedicatedHeapBoundary(bound, 17)).toBe(true);
  for (const delta of [
    { hardLimit: null },
    { hardLimit: "max" },
    { hardLimit: "" },
    { hardLimit: "0" },
    { members: "17\n19\n" },
    { members: "19" },
    { descendants: "nr_descendants 1\n" },
    { swapLimit: "max" },
    { outsideHeadroom: 128 },
    { outsideHeadroom: NaN },
  ])
    expect(isDedicatedHeapBoundary({ ...bound, ...delta }, 17)).toBe(false);
});

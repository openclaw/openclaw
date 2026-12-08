import { Session } from "node:inspector/promises";
import { expect, it, vi } from "vitest";
import { startCollectedHeapSampling } from "../../scripts/lib/heap-sampling.ts";

it("returns the Inspector start promise and lets the caller stop collected-object sampling", async () => {
  const session = new Session();
  const post = vi.spyOn(session, "post");
  try {
    const started = startCollectedHeapSampling(session, 8192);
    await started;
    await session.post("HeapProfiler.stopSampling");

    expect(post).toHaveBeenCalledWith("HeapProfiler.startSampling", {
      samplingInterval: 8192,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    expect(started).toBe(post.mock.results[0]?.value);
  } finally {
    session.disconnect();
  }
});

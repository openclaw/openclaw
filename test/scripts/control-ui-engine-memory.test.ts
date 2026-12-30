import { existsSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEngineMemoryCollector,
  summarizeWebKitHeap,
} from "../../scripts/lib/control-ui-engine-memory.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.useRealTimers());

describe("Firefox collection", () => {
  function pageWithGc(requestGC: () => Promise<void>) {
    const evaluate = vi.fn().mockResolvedValue(false);
    return { page: { evaluate, requestGC } as unknown as Page, evaluate };
  }

  it("settles before sequential GC requests without inventing heap measurements or a snapshot", async () => {
    const first = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const requestGC = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return first.promise;
      })
      .mockResolvedValue(undefined);
    const { page, evaluate } = pageWithGc(requestGC);
    const file = path.join(temporary.make("firefox-memory-"), "snapshot.heapsnapshot");
    const collector = await createEngineMemoryCollector(page, "firefox");
    const capture = collector.capture(file);
    await started.promise;
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(requestGC).toHaveBeenCalledTimes(1);
    first.resolve();
    expect(await capture).toMatchObject({
      collection: "firefox-gc",
      heapUsedBytes: null,
      heapTotalBytes: null,
      backingStorageBytes: null,
      processRssBytes: null,
      engineMemory: null,
      snapshot: null,
      dom: null,
    });
    expect(requestGC).toHaveBeenCalledTimes(2);
    expect(existsSync(file)).toBe(false);
    await collector.dispose();
  });

  it("propagates a GC failure and clears the capture deadline", async () => {
    vi.useFakeTimers();
    const requestGC = vi.fn().mockRejectedValue(new Error("collector disconnected"));
    const { page } = pageWithGc(requestGC);
    const collector = await createEngineMemoryCollector(page, "firefox");
    await expect(collector.capture("unused.heapsnapshot")).rejects.toThrow(
      "collector disconnected",
    );
    expect(requestGC).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1, 2])(
    "bounds a stalled request %i and prevents late collection work",
    async (pendingCall) => {
      vi.useFakeTimers();
      const pending = Promise.withResolvers<void>();
      const requestGC = vi.fn().mockResolvedValue(undefined);
      if (pendingCall === 2) {
        requestGC.mockResolvedValueOnce(undefined);
      }
      requestGC.mockReturnValueOnce(pending.promise);
      const { page } = pageWithGc(requestGC);
      const collector = await createEngineMemoryCollector(page, "firefox");
      const capture = collector.capture("unused.heapsnapshot");
      const rejected = expect(capture).rejects.toThrow("Firefox GC requests timed out");
      await vi.advanceTimersByTimeAsync(10_001);
      await rejected;
      expect(requestGC).toHaveBeenCalledTimes(pendingCall);
      expect(vi.getTimerCount()).toBe(0);
      pending.resolve();
      await Promise.resolve();
      expect(requestGC).toHaveBeenCalledTimes(pendingCall);
    },
  );
});

describe("WebKit Inspector heap protocol", () => {
  it("counts self sizes and native DOM wrappers independently from object/internal flags", () => {
    const result = summarizeWebKitHeap({
      version: 3,
      type: "Inspector",
      nodeClassNames: ["<root>", "Object", "HTMLDivElement", "FunctionCodeBlock"],
      nodes: [0, 0, 0, 0, 1, 32, 1, 2, 2, 48, 2, 4, 3, 96, 3, 1, 4, 48, 2, 4],
    });
    expect(result).toEqual({
      snapshot: {
        bytes: 224,
        nodes: 4,
        classes: {
          Object: { count: 1, bytes: 32, internal: 0, objects: 1, dom: 0, native: null },
          HTMLDivElement: { count: 2, bytes: 96, internal: 0, objects: 0, dom: 2, native: null },
          FunctionCodeBlock: { count: 1, bytes: 96, internal: 1, objects: 0, dom: 0, native: null },
        },
      },
      domNodes: [
        { id: 2, name: "HTMLDivElement", bytes: 48 },
        { id: 4, name: "HTMLDivElement", bytes: 48 },
      ],
    });
  });
});

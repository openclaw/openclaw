import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runWithTimeout } from "./embeddings.js";
import { startMemoryRecall } from "./recall-service.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("memory-lancedb recall deadline", () => {
  test("rejects task success after the recall deadline", async () => {
    vi.useFakeTimers();
    const nowSpy = vi.spyOn(performance, "now").mockReturnValue(0);
    const pending = createDeferred<string>();
    const result = runWithTimeout({
      timeoutMs: 15_000,
      task: () => pending.promise,
    });
    await Promise.resolve();

    nowSpy.mockReturnValue(15_000);
    pending.resolve("late success");

    await expect(result).resolves.toEqual({ status: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([false, true])(
    "does not start search after expired embedding (timer settled: %s)",
    async (settled) => {
      vi.useFakeTimers();
      const nowSpy = vi.spyOn(performance, "now").mockReturnValue(0);
      const embedding = createDeferred<number[]>();
      const search = vi.fn(async () => []);
      const beforeSearch = vi.fn();
      const operation = startMemoryRecall({
        timeoutMs: 15_000,
        embed: () => embedding.promise,
        beforeSearch,
        search,
      });
      nowSpy.mockReturnValue(15_000);
      if (settled) {
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(operation.result).resolves.toEqual({ status: "timeout" });
      }
      embedding.resolve([1, 0]);
      await vi.advanceTimersByTimeAsync(0);

      await expect(operation.result).resolves.toEqual({ status: "timeout" });
      expect(beforeSearch).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      expect(operation.phase).toBe("embedding");
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test("keeps the embed/search budget monotonic, integer, and skew-proof", async () => {
    vi.useFakeTimers();
    const nowSpy = vi.spyOn(performance, "now").mockReturnValue(1_000.25);
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(10_000);
    let embedBudget = 0;
    let searchBudget = 0;
    startMemoryRecall({
      timeoutMs: 60_000,
      embed: async (readBudget) => {
        nowSpy.mockReturnValue(1_001.75);
        dateNowSpy.mockReturnValue(0);
        embedBudget = readBudget();
        return [0.1, 0.2, 0.3];
      },
      search: async (_vector, budget) => {
        searchBudget = budget;
        return [];
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(embedBudget).toBe(59_998);
    expect(searchBudget).toBe(59_998);
  });
});

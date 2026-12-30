import { afterAll, describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { matchCronStreamLines } from "./cron-stream-matcher.js";

const pool = new WorkerTaskPool<{ pattern: string; lines: string[] }, boolean>({
  workerUrl: resolveRuntimeProcessEntrypointUrl("cronStreamMatcher"),
  maxWorkers: 1,
});

afterAll(async () => {
  await pool.close();
});

describe("cron stream matcher", () => {
  it.each([
    { name: "empty line", pattern: "^$", lines: [""], matches: true },
    {
      name: "separate complete lines",
      pattern: "^build-start .* build-complete$",
      lines: ["build-start ", " build-complete"],
      matches: false,
    },
  ])("evaluates $name in the worker", async ({ pattern, lines, matches }) => {
    await expect(pool.run({ pattern, lines }, { timeoutMs: 10_000 })).resolves.toBe(matches);
  });

  it("expires delayed matching instead of returning a nonmatch", async () => {
    vi.useFakeTimers();
    const gate = createEnteredGate();
    const delayed = vi.spyOn(WorkerTaskPool.prototype, "run");
    delayed.mockImplementationOnce(function (
      this: WorkerTaskPool<unknown, unknown>,
      input,
      options,
    ) {
      delayed.mockRestore();
      return this.run(async () => {
        await gate.hold();
        return input;
      }, options);
    });
    try {
      const result = expect(matchCronStreamLines("^ready$", ["ready"])).rejects.toMatchObject({
        code: "timeout",
      });
      await gate.entered;
      await vi.advanceTimersByTimeAsync(3_000);
      await result;
    } finally {
      gate.release();
      delayed.mockRestore();
      vi.useRealTimers();
    }
  });
});

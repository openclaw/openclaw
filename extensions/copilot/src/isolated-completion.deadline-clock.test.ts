import { describe, expect, it, vi } from "vitest";
import { runCopilotIsolatedCompletion } from "./isolated-completion.js";
import { createCopilotIsolatedCompletionParams } from "./isolated-completion.test-support.js";
import type { CopilotClientPool } from "./runtime.js";

const ISOLATED_COMPLETION_PARAMS = createCopilotIsolatedCompletionParams({ timeoutMs: 1000 });

describe("runCopilotIsolatedCompletion deadline clock", () => {
  it.each([
    { direction: "backward", shift: -5_000 },
    { direction: "forward", shift: 5_000 },
  ])(
    "keeps a stalled acquire on the configured deadline after a $direction wall-clock shift",
    async ({ shift }) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const pool: CopilotClientPool = {
          acquire: async () => await new Promise<never>(() => {}),
          release: async () => {},
          dispose: async () => [],
          size: () => 0,
        };
        const getPool = async () => {
          vi.setSystemTime(Date.now() + shift);
          return pool;
        };

        let settled: unknown;
        const run = runCopilotIsolatedCompletion(ISOLATED_COMPLETION_PARAMS, getPool).catch(
          (error: unknown) => {
            settled = error;
          },
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1000);
        await run;
        expect(settled).toBeInstanceOf(Error);
        expect((settled as Error).message).toMatch(/timed out after 1000ms/);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

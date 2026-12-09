import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

// mock-isolation: this suite exercises process lifecycle/output; requester admission is covered
// by cron-stream-source-authority.test.ts and the full Gateway restart proof.
vi.mock("./cron-stream-source-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cron-stream-source-authority.js")>()),
  prepareCronStreamSourceAuthority: async () => ({ isCurrent: () => true, release: () => {} }),
}));

import { createDeferred } from "../../test/helpers/promise.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import * as matcher from "./cron-stream-matcher.js";
import {
  createCronStreamMatchingJob,
  createCronStreamWatcherFixture,
  job,
} from "./cron-stream-watchers.test-helpers.js";

let activeWatcher: ReturnType<typeof createCronStreamWatcherFixture>["watchers"] | undefined;
function fixture(...args: Parameters<typeof createCronStreamWatcherFixture>) {
  const result = createCronStreamWatcherFixture(...args);
  activeWatcher = result.watchers;
  return result;
}
afterEach(async () => {
  try {
    await activeWatcher?.stopAll("shutdown");
  } finally {
    activeWatcher = undefined;
    vi.restoreAllMocks();
  }
});

describe("cron stream matching lifecycle", () => {
  it("dispatches complete long lines through the matching worker", async () => {
    const { fake, fireBatch, watchers } = fixture({ minIntervalMs: 1 });
    await watchers.start(createCronStreamMatchingJob("^build-start .* build-complete$"));
    fake.inputs[0]?.onStdout?.(`build-start ${"x".repeat(3_000)} build-complete\n`);
    await vi.waitFor(() => expect(fireBatch).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(fireBatch.mock.calls[0]?.[1]).toMatch(/^build-start x.*\[truncated\]$/u);
  });

  it("matches a literal trailing space without accepting a longer prefix", async () => {
    const { fake, fireBatch, watchers } = fixture({ minIntervalMs: 1 });
    await watchers.start(createCronStreamMatchingJob("^ERROR "));
    fake.inputs[0]?.onStdout?.(`ERRORLESS\nERROR ok ${"x".repeat(3_000)}\n`);
    await vi.waitFor(() => expect(fireBatch).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(fireBatch.mock.calls[0]?.[1]).toMatch(/^ERROR ok .*\[truncated\]$/u);
  });

  it("stops and records a matching timeout instead of silently dropping the event", async () => {
    vi.spyOn(matcher, "matchCronStreamLines").mockRejectedValueOnce(
      new WorkerTaskError("controlled matcher timeout", "timeout"),
    );
    const { fake, fireBatch, recordFailure, watchers } = fixture();
    await watchers.start(createCronStreamMatchingJob("^ready$"));
    fake.inputs[0]?.onStdout?.("ready\n");
    await vi.waitFor(() => expect(watchers.inspect("stream-job")?.state).toBe("stopped"));
    expect(recordFailure).toHaveBeenCalledWith(
      "stream-job",
      "stream source match failed: controlled matcher timeout; check the match expression and Gateway load, then re-enable the job",
      expect.objectContaining({
        streamStatus: "error",
        streamRestartExhausted: true,
      }),
      expect.any(String),
      expect.any(String),
    );
    expect(fake.runs[0]?.cancel).toHaveBeenCalledWith("manual-cancel");
    expect(watchers.inspect("stream-job")?.droppedBatches).toBe(1);
    expect(fireBatch).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "line", text: "ready\n", dropped: 1 },
    { mode: "match", text: "ready\n", dropped: 1 },
    { mode: "match", text: "pending\n", dropped: 0 },
  ])("accounts for queued $mode input when disable wins", async ({ mode, text, dropped }) => {
    const { fake, fireBatch, watchers } = fixture();
    await watchers.start(mode === "line" ? job() : createCronStreamMatchingJob("^ready$"));
    fake.inputs[0]?.onStdout?.(text);
    await watchers.stop("stream-job", "disabled");
    expect(watchers.inspect("stream-job")?.droppedBatches).toBe(dropped);
    expect(fireBatch).not.toHaveBeenCalled();
  });

  it.each(["ready\n", "pending\nready\n"])(
    "joins cancelled matching and accounts for stopped input %j",
    async (chunk) => {
      const entered = createDeferred<AbortSignal | undefined>();
      const result = createDeferred<boolean>();
      vi.spyOn(matcher, "matchCronStreamLines").mockImplementationOnce(
        async (_pattern, _lines, signal) => {
          entered.resolve(signal);
          return await result.promise;
        },
      );
      const { fake, fireBatch, recordFailure, watchers } = fixture();
      try {
        await watchers.start(createCronStreamMatchingJob("^ready$"));
        fake.inputs[0]?.onStdout?.(chunk);
        const signal = await entered.promise;
        await delay(0);
        const stopped = vi.fn();
        const stop = watchers.stop("stream-job", "disabled").then(stopped);
        expect(signal?.aborted).toBe(true);
        await delay(0);
        expect(stopped).not.toHaveBeenCalled();
        result.resolve(true);
        await stop;
        expect(fireBatch).not.toHaveBeenCalled();
        expect(recordFailure).not.toHaveBeenCalled();
        expect(watchers.inspect("stream-job")?.droppedBatches).toBe(1);
        expect(watchers.activeJobIds()).toEqual([]);
      } finally {
        result.resolve(false);
      }
    },
  );

  it("does not count a line-mode prefix whose continuation was dropped before disable", async () => {
    const { fake, fireBatch, watchers } = fixture();
    await watchers.start(
      job({ schedule: { kind: "stream", command: ["stream-source"], maxBatchBytes: 1_024 } }),
    );
    fake.inputs[0]?.onStdout?.("x".repeat(4_096));
    fake.inputs[0]?.onStdout?.("tail\n");
    await watchers.stop("stream-job", "disabled");
    expect(watchers.inspect("stream-job")?.droppedBatches).toBe(0);
    expect(fireBatch).not.toHaveBeenCalled();
  });
});

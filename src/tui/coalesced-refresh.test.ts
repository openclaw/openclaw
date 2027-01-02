import { describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { createTuiRefreshCoalescer } from "./coalesced-refresh.js";

describe("createTuiRefreshCoalescer", () => {
  it("starts a fresh read when the previous drain finishes in the same turn", async () => {
    const read = createDeferredCore();
    const refresh = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(read.promise)
      .mockResolvedValue(undefined);
    const runner = createTuiRefreshCoalescer(refresh);

    const first = runner.run();
    const next = read.promise.then(() => runner.run());
    read.resolve();

    await Promise.all([first, next]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(runner.isRunning()).toBe(false);
  });

  it("releases the active read when the callback throws before returning a promise", async () => {
    const error = new Error("read failed");
    const refresh = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => {
        throw error;
      })
      .mockResolvedValue(undefined);
    const runner = createTuiRefreshCoalescer(refresh);

    await expect(runner.run()).rejects.toBe(error);
    expect(runner.isRunning()).toBe(false);
    await runner.run();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

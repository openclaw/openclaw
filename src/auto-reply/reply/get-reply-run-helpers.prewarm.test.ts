import { describe, expect, it, vi } from "vitest";
import { prewarmMediaUnderstandingRuntime } from "./get-reply-run-helpers.js";

describe("prewarmMediaUnderstandingRuntime", () => {
  it("loads the shared media understanding apply runtime", async () => {
    const loadApplyRuntime = vi.fn(async () => ({ applyMediaUnderstanding: vi.fn() }));

    await prewarmMediaUnderstandingRuntime({
      timeoutMs: 1_000,
      loadApplyRuntime,
    });

    expect(loadApplyRuntime).toHaveBeenCalledTimes(1);
  });

  it("swallows loader rejections without throwing so later media turns can still lazy-load", async () => {
    const loadApplyRuntime = vi.fn(async () => {
      throw new Error("apply runtime failed");
    });

    await expect(
      prewarmMediaUnderstandingRuntime({
        timeoutMs: 1_000,
        loadApplyRuntime,
      }),
    ).resolves.toBeUndefined();
    expect(loadApplyRuntime).toHaveBeenCalledTimes(1);
  });

  it("bounds slow imports with the configured timeout", async () => {
    const neverSettling = new Promise<never>(() => {});
    const startedAt = Date.now();

    await expect(
      prewarmMediaUnderstandingRuntime({
        timeoutMs: 25,
        loadApplyRuntime: () => neverSettling,
      }),
    ).resolves.toBeUndefined();

    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

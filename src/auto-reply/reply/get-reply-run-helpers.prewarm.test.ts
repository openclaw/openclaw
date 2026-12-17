import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prewarmMediaUnderstandingRuntime } from "./get-reply-run-helpers.js";

describe("prewarmMediaUnderstandingRuntime", () => {
  it("loads media understanding runtime and builds the provider registry with runtime config", async () => {
    const cfg = {} as OpenClawConfig;
    const loadApplyRuntime = vi.fn(async () => ({ applyMediaUnderstanding: vi.fn() }));
    const buildMediaUnderstandingRegistry = vi.fn(() => new Map());
    const loadProviderRegistry = vi.fn(async () => ({ buildMediaUnderstandingRegistry }));

    await prewarmMediaUnderstandingRuntime({
      timeoutMs: 1_000,
      loadApplyRuntime,
      loadProviderRegistry,
      getConfig: () => cfg,
    });

    expect(loadApplyRuntime).toHaveBeenCalledTimes(1);
    expect(loadProviderRegistry).toHaveBeenCalledTimes(1);
    expect(buildMediaUnderstandingRegistry).toHaveBeenCalledWith(undefined, cfg);
  });

  it("swallows loader rejections and registry build errors without throwing", async () => {
    const loadApplyRuntime = vi.fn(async () => {
      throw new Error("apply runtime failed");
    });
    const buildMediaUnderstandingRegistry = vi.fn(() => {
      throw new Error("registry build failed");
    });
    const loadProviderRegistry = vi.fn(async () => ({ buildMediaUnderstandingRegistry }));

    await expect(
      prewarmMediaUnderstandingRuntime({
        timeoutMs: 1_000,
        loadApplyRuntime,
        loadProviderRegistry,
        getConfig: () => null,
      }),
    ).resolves.toBeUndefined();
    expect(buildMediaUnderstandingRegistry).toHaveBeenCalledWith(undefined, undefined);
  });

  it("bounds slow imports with the configured timeout", async () => {
    const neverSettling = new Promise<never>(() => {});
    const startedAt = Date.now();

    await expect(
      prewarmMediaUnderstandingRuntime({
        timeoutMs: 25,
        loadApplyRuntime: () => neverSettling,
        loadProviderRegistry: () => neverSettling,
        getConfig: () => null,
      }),
    ).resolves.toBeUndefined();

    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

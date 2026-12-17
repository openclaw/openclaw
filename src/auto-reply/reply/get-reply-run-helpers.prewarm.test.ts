import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prewarmMediaUnderstandingRuntime } from "./get-reply-run-helpers.js";

describe("prewarmMediaUnderstandingRuntime", () => {
  it("loads the shared apply runtime and warms the media provider registry with config", async () => {
    const loadApplyRuntime = vi.fn(async () => ({ applyMediaUnderstanding: vi.fn() }));
    const buildMediaUnderstandingRegistry = vi.fn(() => new Map());
    const loadProviderRegistry = vi.fn(async () => ({ buildMediaUnderstandingRegistry }));
    const config: OpenClawConfig = { tools: { media: { audio: { enabled: true } } } };

    await prewarmMediaUnderstandingRuntime({
      config,
      timeoutMs: 1_000,
      loadApplyRuntime,
      loadProviderRegistry,
    });

    expect(loadApplyRuntime).toHaveBeenCalledTimes(1);
    expect(loadProviderRegistry).toHaveBeenCalledTimes(1);
    expect(buildMediaUnderstandingRegistry).toHaveBeenCalledExactlyOnceWith(undefined, config);
  });

  it("skips building the provider registry if cancelled before registry load settles", async () => {
    const loadApplyRuntime = vi.fn(async () => ({ applyMediaUnderstanding: vi.fn() }));
    const buildMediaUnderstandingRegistry = vi.fn(() => new Map());
    const loadProviderRegistry = vi.fn(async () => ({ buildMediaUnderstandingRegistry }));

    await prewarmMediaUnderstandingRuntime({
      isCancelled: () => true,
      timeoutMs: 1_000,
      loadApplyRuntime,
      loadProviderRegistry,
    });

    expect(buildMediaUnderstandingRegistry).not.toHaveBeenCalled();
  });

  it("swallows loader and registry rejections without throwing so later media turns can still lazy-load", async () => {
    const loadApplyRuntime = vi.fn(async () => {
      throw new Error("apply runtime failed");
    });
    const loadProviderRegistry = vi.fn(async () => ({
      buildMediaUnderstandingRegistry: () => {
        throw new Error("provider registry failed");
      },
    }));

    await expect(
      prewarmMediaUnderstandingRuntime({
        timeoutMs: 1_000,
        loadApplyRuntime,
        loadProviderRegistry,
      }),
    ).resolves.toBeUndefined();
    expect(loadApplyRuntime).toHaveBeenCalledTimes(1);
    expect(loadProviderRegistry).toHaveBeenCalledTimes(1);
  });

  it("bounds slow imports with the configured timeout", async () => {
    const neverSettling = new Promise<never>(() => {});
    const startedAt = Date.now();

    await expect(
      prewarmMediaUnderstandingRuntime({
        timeoutMs: 25,
        loadApplyRuntime: () => neverSettling,
        loadProviderRegistry: () => neverSettling,
      }),
    ).resolves.toBeUndefined();

    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

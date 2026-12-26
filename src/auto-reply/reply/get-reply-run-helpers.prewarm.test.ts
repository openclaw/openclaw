import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const APPLY_RUNTIME_MODULE = "../../media-understanding/apply.runtime.js";
const PROVIDER_REGISTRY_MODULE = "../../media-understanding/provider-registry.js";

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock(APPLY_RUNTIME_MODULE);
  vi.doUnmock(PROVIDER_REGISTRY_MODULE);
  vi.resetModules();
});

describe("prewarmMediaUnderstandingRuntime", () => {
  it("loads the shared apply runtime and warms the media provider registry with config", async () => {
    vi.resetModules();
    const applyMediaUnderstanding = vi.fn();
    const buildMediaUnderstandingRegistry = vi.fn(() => new Map());
    let applyImportCount = 0;

    vi.doMock(APPLY_RUNTIME_MODULE, () => {
      applyImportCount += 1;
      return { applyMediaUnderstanding };
    });
    vi.doMock(PROVIDER_REGISTRY_MODULE, () => ({ buildMediaUnderstandingRegistry }));

    const { loadMediaUnderstandingApplyRuntime, prewarmMediaUnderstandingRuntime } =
      await import("./get-reply-run-helpers.js");
    const config: OpenClawConfig = { tools: { media: { audio: { enabled: true } } } };

    await prewarmMediaUnderstandingRuntime({ config });

    expect(applyImportCount).toBe(1);
    expect(buildMediaUnderstandingRegistry).toHaveBeenCalledExactlyOnceWith(undefined, config);

    const loaded = await loadMediaUnderstandingApplyRuntime();
    expect(loaded.applyMediaUnderstanding).toBe(applyMediaUnderstanding);
    expect(applyImportCount).toBe(1);
  });

  it("skips building the provider registry when cancelled before registry load settles", async () => {
    vi.resetModules();
    const applyMediaUnderstanding = vi.fn();
    const buildMediaUnderstandingRegistry = vi.fn(() => new Map());

    vi.doMock(APPLY_RUNTIME_MODULE, () => ({ applyMediaUnderstanding }));
    vi.doMock(PROVIDER_REGISTRY_MODULE, () => ({ buildMediaUnderstandingRegistry }));

    const { prewarmMediaUnderstandingRuntime } = await import("./get-reply-run-helpers.js");

    await prewarmMediaUnderstandingRuntime({ isCancelled: () => true });

    expect(buildMediaUnderstandingRegistry).not.toHaveBeenCalled();
  });

  it("swallows warmup failures and lets a subsequent media turn load and apply normally", async () => {
    vi.resetModules();
    const applyMediaUnderstanding = vi.fn(async () => ({
      appliedImage: false,
      appliedAudio: true,
      appliedVideo: false,
      appliedFile: false,
    }));
    const buildMediaUnderstandingRegistry = vi.fn(() => {
      throw new Error("provider registry failed");
    });
    let applyImportAttempt = 0;

    vi.doMock(APPLY_RUNTIME_MODULE, () => {
      applyImportAttempt += 1;
      if (applyImportAttempt === 1) {
        throw new Error("apply runtime failed");
      }
      return { applyMediaUnderstanding };
    });
    vi.doMock(PROVIDER_REGISTRY_MODULE, () => ({ buildMediaUnderstandingRegistry }));

    const { loadMediaUnderstandingApplyRuntime, prewarmMediaUnderstandingRuntime } =
      await import("./get-reply-run-helpers.js");

    await expect(prewarmMediaUnderstandingRuntime()).resolves.toBeUndefined();
    expect(applyImportAttempt).toBe(1);
    expect(buildMediaUnderstandingRegistry).toHaveBeenCalledTimes(1);

    const runtime = await loadMediaUnderstandingApplyRuntime();
    expect(applyImportAttempt).toBe(2);
    expect(runtime.applyMediaUnderstanding).toBe(applyMediaUnderstanding);
    await expect(runtime.applyMediaUnderstanding({} as never)).resolves.toMatchObject({
      appliedAudio: true,
    });
    expect(applyMediaUnderstanding).toHaveBeenCalledTimes(1);
  });

  it("bounds hanging warmup imports using the production 30 s timeout", async () => {
    vi.resetModules();
    vi.useFakeTimers();

    vi.doMock(APPLY_RUNTIME_MODULE, () => new Promise<never>(() => {}));
    vi.doMock(PROVIDER_REGISTRY_MODULE, () => new Promise<never>(() => {}));

    const { prewarmMediaUnderstandingRuntime } = await import("./get-reply-run-helpers.js");

    let settled = false;
    const prewarm = prewarmMediaUnderstandingRuntime().then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(prewarm).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });
});

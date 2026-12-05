import { expect, it, vi } from "vitest";
import {
  beginModelCatalogSnapshot,
  getModelCatalogCache,
  startDeferredModelCatalogSnapshot,
} from "./model-catalog-cache.ts";

it("starts the snapshot fallback window at release, not at hello", async () => {
  vi.useFakeTimers();
  try {
    const client = { request: vi.fn() };
    const scope = { sessionKey: "agent:main:fixture", agentId: "main" };
    const requestPublication = vi.fn();
    const read = beginModelCatalogSnapshot(client, scope, true, requestPublication);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read.signal?.aborted).toBe(false);
    expect(requestPublication).not.toHaveBeenCalled();
    startDeferredModelCatalogSnapshot(client, { ...scope, sessionKey: "agent:main:other" });
    expect(requestPublication).not.toHaveBeenCalled();
    startDeferredModelCatalogSnapshot(client, scope);
    startDeferredModelCatalogSnapshot(client, scope);
    expect(requestPublication).toHaveBeenCalledExactlyOnceWith(read);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read.signal?.aborted).toBe(true);
    expect(getModelCatalogCache(client).snapshot).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

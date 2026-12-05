import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { captureProviderCatalogExpiries } from "./provider-catalog-expiry.js";
import {
  clearLiveCatalogCacheForTests,
  getCachedLiveCatalogValue,
  getLiveCatalogRetainedData,
  invalidateLiveCatalogResponses,
} from "./provider-live-catalog-cache.js";

beforeEach(clearLiveCatalogCacheForTests);
afterEach(() => {
  clearLiveCatalogCacheForTests();
  vi.useRealTimers();
});

describe("live catalog cache lifecycle", () => {
  it("releases expired account catalogs without another read and preserves newer refreshes", async () => {
    vi.useFakeTimers();
    const read = (account: string, ttlMs: number) =>
      getCachedLiveCatalogValue({
        keyParts: [account],
        ttlMs,
        load: async () => [`${account}/model`],
      });
    await read("idle", 100);
    await read("active", 200);
    await vi.advanceTimersByTimeAsync(50);
    await captureProviderCatalogExpiries(() => read("active", 300), { refresh: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(getLiveCatalogRetainedData()[0]?.entries).toBe(1);
    await vi.advanceTimersByTimeAsync(150);
    expect(getLiveCatalogRetainedData()[0]?.entries).toBe(0);

    await read("closing", 1_000);
    await drainGlobalSingletonLifecycleState("close");
    expect(getLiveCatalogRetainedData()[0]?.entries).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves warm catalogs across restarts and reloads, then releases them on close", async () => {
    const load = vi.fn(async () => ["fixture/model"]);
    const read = () => getCachedLiveCatalogValue({ keyParts: ["lifecycle"], load });
    const original = await read();

    for (const event of ["restart", "plugin-registry", "shared-state"] as const) {
      await drainGlobalSingletonLifecycleState(event);
      expect(await read()).toBe(original);
    }
    expect(load).toHaveBeenCalledOnce();

    await drainGlobalSingletonLifecycleState("close");
    expect(await read()).toEqual(original);
    expect(load).toHaveBeenCalledTimes(2);

    await drainGlobalSingletonLifecycleState("close");
    await read();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("retires only refreshed credentials without cancelling an admitted load", async () => {
    const read = (credential: string, load: () => Promise<string>) =>
      getCachedLiveCatalogValue({ keyParts: ["fixture-endpoint", credential], load });
    const siblingLoad = vi.fn(async () => "sibling-offer");
    await read("sibling", siblingLoad);
    const { refreshedResponseKeys } = await captureProviderCatalogExpiries(
      () => read("selected", async () => "worker-offer"),
      { refresh: true },
    );
    const completion = createDeferred<string>();
    const admitted = captureProviderCatalogExpiries(
      () => read("selected", () => completion.promise),
      {
        refresh: true,
      },
    );

    invalidateLiveCatalogResponses(refreshedResponseKeys!);
    const next = read("selected", async () => "next-offer");
    completion.resolve("old-offer");
    await expect(admitted).resolves.toMatchObject({ value: "old-offer" });
    await expect(next).resolves.toBe("next-offer");
    await expect(read("selected", async () => "unexpected-load")).resolves.toBe("next-offer");
    await expect(read("sibling", siblingLoad)).resolves.toBe("sibling-offer");
    expect(siblingLoad).toHaveBeenCalledOnce();
  });

  it("lets an admitted load finish without repopulating a closed cache", async () => {
    const completion = createDeferred<string[]>();
    const keyParts = ["pending-lifecycle"];
    const pending = getCachedLiveCatalogValue({ keyParts, load: () => completion.promise });

    await drainGlobalSingletonLifecycleState("close");
    completion.resolve(["fixture/old"]);
    await expect(pending).resolves.toEqual(["fixture/old"]);

    const load = vi.fn(async () => ["fixture/current"]);
    await expect(getCachedLiveCatalogValue({ keyParts, load })).resolves.toEqual([
      "fixture/current",
    ]);
    expect(load).toHaveBeenCalledOnce();
  });
});

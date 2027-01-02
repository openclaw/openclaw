import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import {
  captureProviderCatalogExpiries,
  withProviderCatalogDiscoveryBudget,
} from "./provider-catalog-expiry.js";
import {
  clearLiveCatalogCacheForTests,
  getCachedLiveCatalogValue,
  getLiveCatalogRetainedData,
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

  it.each([
    { newer: "reject", first: "older", expected: "older" },
    { newer: "reject", first: "newer", expected: "older" },
    { newer: "skip", first: "older", expected: "older" },
    { newer: "skip", first: "newer", expected: "older" },
    { newer: "success", first: "older", expected: "newer" },
    { newer: "success", first: "newer", expected: "newer" },
  ] as const)(
    "retains the newest successful load ($newer, $first resolves first)",
    async ({ newer, first, expected }) => {
      const slow = createDeferred<string>();
      const fast = createDeferred<string>();
      const load = vi
        .fn<() => Promise<string>>()
        .mockReturnValueOnce(slow.promise)
        .mockReturnValueOnce(fast.promise)
        .mockResolvedValue("refetched");
      const read = (budget: number) =>
        withProviderCatalogDiscoveryBudget(budget, () =>
          getCachedLiveCatalogValue({
            keyParts: ["interleaved"],
            load,
            shouldCache: (value) => value !== "skip",
          }),
        );
      const previous = read(30_000);
      const next = read(1_000);
      const finishNew = async () => {
        if (newer === "reject") {
          fast.reject(new Error("list unavailable"));
          await expect(next).rejects.toThrow("list unavailable");
        } else {
          fast.resolve(newer === "skip" ? "skip" : "newer");
          await expect(next).resolves.toBe(newer === "skip" ? "skip" : "newer");
        }
      };
      if (first === "newer") {
        await finishNew();
      }
      slow.resolve("older");
      await expect(previous).resolves.toBe("older");
      if (first === "older") {
        await finishNew();
      }
      await expect(read(750)).resolves.toBe(expected);
      expect(load).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { first: "older", refresh: false, expected: "newer" },
    { first: "older", refresh: true, expected: "newer" },
    { first: "newer", refresh: false, expected: "newer" },
    { first: "newer", refresh: true, expected: "older" },
  ] as const)(
    "shares in-flight work between completions ($first finishes first, refresh=$refresh)",
    async ({ first, refresh: refreshSibling, expected }) => {
      const older = createDeferred<string>();
      const newer = createDeferred<string>();
      const load = vi
        .fn<() => Promise<string>>()
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise)
        .mockResolvedValue("duplicate");
      const read = (budget: number, refresh: boolean) =>
        withProviderCatalogDiscoveryBudget(budget, () =>
          captureProviderCatalogExpiries(
            () => getCachedLiveCatalogValue({ keyParts: ["refresh-order"], load }),
            { refresh },
          ),
        );
      const a = read(30_000, true);
      const b = read(1_000, true);
      const olderFirst = first === "older";
      (olderFirst ? older : newer).resolve(first);
      expect((await (olderFirst ? a : b)).value).toBe(first);
      const sibling = read(olderFirst ? 1_000 : 30_000, refreshSibling);
      older.resolve("older");
      newer.resolve("newer");
      expect((await a).value).toBe("older");
      expect((await b).value).toBe("newer");
      expect((await sibling).value).toBe(expected);
      expect((await read(750, false)).value).toBe("newer");
      expect(load).toHaveBeenCalledTimes(2);
    },
  );

  it("does not rejoin a superseded load after the newer result expires", async () => {
    const older = createDeferred<string>();
    const load = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce("newer")
      .mockResolvedValue("refreshed");
    let now = 0;
    const read = (budget: number, ttlMs: number) =>
      withProviderCatalogDiscoveryBudget(budget, () =>
        getCachedLiveCatalogValue({ keyParts: ["expiry-order"], load, ttlMs, now: () => now }),
      );
    const first = read(30_000, 60_000);
    await expect(read(1_000, 200)).resolves.toBe("newer");
    now = 201;
    const next = read(30_000, 60_000);
    older.resolve("older");
    await expect(first).resolves.toBe("older");
    await expect(next).resolves.toBe("refreshed");
    await expect(read(1_000, 200)).resolves.toBe("refreshed");
    expect(load).toHaveBeenCalledTimes(3);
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

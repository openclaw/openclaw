import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createLazyPromise, createLazyPromiseLoader, getOrCreatePromise } from "./lazy-promise.js";

function cachedLoad(options: Parameters<typeof getOrCreatePromise<string, string>>[3]) {
  const cache = new Map<string, Promise<string>>();
  const load = (key: string, create: () => Promise<string>) =>
    getOrCreatePromise(cache, key, create, options);
  return { cache, load };
}

const recoveringLoad = () =>
  vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error("transient"))
    .mockResolvedValue("recovered");

describe("lazy promises", () => {
  it("evicts only rejected loads when rejection caching is disabled", async () => {
    const { load } = cachedLoad({ cacheRejections: false });
    const create = recoveringLoad();

    await expect(load("a", create)).rejects.toThrow("transient");
    await expect(load("a", create)).resolves.toBe("recovered");
    await expect(load("a", create)).resolves.toBe("recovered");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "preserves replacements after stale settlement (resolve=%s)",
    async (resolve) => {
      const { cache, load } = cachedLoad(
        resolve ? { evictOnSettled: true } : { cacheRejections: false },
      );
      const deferred = createDeferred<string>();
      const first = load("a", () => deferred.promise);
      const replacement = Promise.resolve("replacement");
      cache.set("a", replacement);
      if (resolve) {
        deferred.resolve("first");
        await expect(first).resolves.toBe("first");
        await expect(load("b", async () => "settled")).resolves.toBe("settled");
        expect(cache.has("b")).toBe(false);
      } else {
        deferred.reject(new Error("stale"));
        await expect(first).rejects.toThrow("stale");
      }
      expect(cache.get("a")).toBe(replacement);
    },
  );
  it("evicts a rejected in-flight load so the same key can retry", async () => {
    const { cache, load } = cachedLoad({ evictOnSettled: true });
    const error = new Error("transient");
    const create = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValue("recovered");

    const first = load("avatar", create);
    expect(cache.get("avatar")).toBe(first);
    await expect(first).rejects.toBe(error);
    expect(cache.has("avatar")).toBe(false);

    await expect(load("avatar", create)).resolves.toBe("recovered");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("keeps rejected keyed loads by default", async () => {
    const { load } = cachedLoad(undefined);
    const create = recoveringLoad();
    const failed = load("a", create);
    await expect(failed).rejects.toThrow("transient");
    expect(load("a", create)).toBe(failed);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps a rejected load until cleared when rejection caching is enabled", async () => {
    const create = recoveringLoad();
    const loader = createLazyPromiseLoader(create, { cacheRejections: true });
    const failed = loader.load();
    await expect(failed).rejects.toThrow("transient");
    expect(loader.peek()).toBe(failed);
    expect(loader.load()).toBe(failed);
    loader.clear();
    await expect(loader.load()).resolves.toBe("recovered");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("keeps the replacement when a cleared load rejects", async () => {
    const pending = createDeferred<string>();
    const create = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue("replacement");
    const loader = createLazyPromiseLoader(create);
    const stale = loader.load();
    loader.clear();
    const current = loader.load();
    pending.reject(new Error("stale"));
    await expect(stale).rejects.toThrow("stale");
    expect(loader.peek()).toBe(current);
    expect(loader.load()).toBe(current);
    await expect(current).resolves.toBe("replacement");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("returns a reusable single-flight loader", async () => {
    let calls = 0;
    const load = createLazyPromise(async () => `loaded-${++calls}`);

    await expect(Promise.all([load(), load()])).resolves.toEqual(["loaded-1", "loaded-1"]);
    await expect(load()).resolves.toBe("loaded-1");
    expect(calls).toBe(1);
  });
  it("evicts rejected loads by default so retries can recover", async () => {
    const create = recoveringLoad();
    const loader = createLazyPromiseLoader(create);

    await expect(loader.load()).rejects.toThrow("transient");
    await expect(loader.load()).resolves.toBe("recovered");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("clears cached values", async () => {
    let calls = 0;
    const loader = createLazyPromiseLoader(() => `loaded-${++calls}`);

    expect(loader.peek()).toBeUndefined();
    await expect(loader.load()).resolves.toBe("loaded-1");
    await expect(loader.peek()).resolves.toBe("loaded-1");
    loader.clear();
    expect(loader.peek()).toBeUndefined();
    await expect(loader.load()).resolves.toBe("loaded-2");
  });
});

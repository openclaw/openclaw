import { describe, expect, it } from "vitest";
import { LruCache } from "./lru-cache.js";

describe("LruCache", () => {
  it("evicts the least recently used entry", () => {
    const cache = new LruCache<string>(2);

    cache.set("", "empty");
    cache.set("a", "alpha");
    cache.set("b", "bravo");
    expect(cache.get("a")).toBe("alpha");

    cache.set("c", "charlie");

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("alpha");
    expect(cache.get("c")).toBe("charlie");
  });

  it.each([null, undefined])("retains cached %s values", (value) => {
    const cache = new LruCache<string | null | undefined>(2);

    cache.set("retained", value);
    cache.set("older", "old");

    expect(cache.get("retained")).toBe(value);
    cache.set("newest", "new");
    expect([...cache.keys()]).toEqual(["retained", "newest"]);
    expect(cache.get("unknown")).toBeUndefined();
  });

  it("does not promote a peeked entry before revalidation settles", () => {
    const cache = new LruCache<string>(2);
    cache.set("first", "one");
    cache.set("second", "two");

    expect(cache.peek("first")).toBe("one");
    cache.set("third", "three");

    expect([...cache.keys()]).toEqual(["second", "third"]);
  });

  it("reclaims byte capacity on replacement, deletion, and clear", () => {
    const cache = new LruCache<string>(10, { maxBytes: 5, sizeOf: (value) => value.length });
    cache.set("first", "aaa");
    cache.set("second", "bb");
    cache.set("first", "a");
    cache.set("third", "cc");
    expect([...cache.keys()]).toEqual(["second", "first", "third"]);

    cache.delete("second");
    cache.set("fourth", "dd");
    expect([...cache.keys()]).toEqual(["first", "third", "fourth"]);

    cache.deleteValue("cc");
    cache.set("fifth", "ee");
    expect([...cache.keys()]).toEqual(["first", "fourth", "fifth"]);

    cache.clear();
    cache.set("last", "12345");
    expect(cache.get("last")).toBe("12345");
  });

  it("evicts older entries and then an oversized newest entry", () => {
    const cache = new LruCache<string>(2, { maxBytes: 3, sizeOf: (value) => value.length });
    cache.set("first", "a");
    cache.set("second", "b");
    cache.set("oversized", "1234");

    expect(cache.size).toBe(0);
    cache.set("next", "abc");
    expect(cache.get("next")).toBe("abc");
  });

  it("replaces an existing entry without promoting it or inserting a missing key", () => {
    const cache = new LruCache<string | undefined>(2);
    cache.set("first", undefined);
    cache.set("second", "old");
    expect(cache.replaceExisting("missing", "new")).toBe(false);
    expect(cache.replaceExisting("first", "updated")).toBe(true);
    expect([...cache.keys()]).toEqual(["first", "second"]);
    cache.set("third", "new");
    expect([...cache.keys()]).toEqual(["second", "third"]);
  });

  it("charges cached undefined values through reads, replacement and deletion", () => {
    const cache = new LruCache<string | undefined>(3, {
      maxBytes: 3,
      sizeOf: (value) => value?.length ?? 2,
    });
    cache.set("empty", undefined);
    cache.set("second", "b");
    expect(cache.get("empty")).toBeUndefined();
    expect([...cache.keys()]).toEqual(["second", "empty"]);
    expect(cache.replaceExisting("empty", "a")).toBe(true);
    cache.set("third", "c");
    expect([...cache.keys()]).toEqual(["second", "empty", "third"]);
    cache.replaceExisting("empty", undefined);
    expect([...cache.keys()]).toEqual(["empty", "third"]);
    cache.delete("empty");
    cache.set("last", "dd");
    expect([...cache.keys()]).toEqual(["third", "last"]);
  });

  it("accounts for replacement growth and shrinkage in the original eviction order", () => {
    const cache = new LruCache<string>(10, { maxBytes: 5, sizeOf: (value) => value.length });
    cache.set("first", "aaa");
    cache.set("second", "bb");
    cache.replaceExisting("first", "a");
    cache.set("third", "cc");
    expect([...cache.keys()]).toEqual(["first", "second", "third"]);

    cache.replaceExisting("second", "bbbb");
    expect([...cache.keys()]).toEqual(["third"]);
    cache.set("fourth", "ddd");
    expect([...cache.keys()]).toEqual(["third", "fourth"]);
  });

  it.each(["delete", "deleteValue", "set", "replaceExisting", "prune"] as const)(
    "releases recorded byte charges after in-place size mutation during %s",
    (op) => {
      for (const mutatedWeight of [3, 7]) {
        const cache = new LruCache<{ weight: number }>(10, {
          maxBytes: 5,
          sizeOf: (value) => value.weight,
        });
        const original = { weight: 5 };
        cache.set("original", original);
        original.weight = mutatedWeight;

        switch (op) {
          case "delete":
            expect(cache.delete("original")).toBe(true);
            break;
          case "deleteValue":
            cache.deleteValue(original);
            break;
          case "set":
            cache.set("original", { weight: 1 });
            expect(cache.delete("original")).toBe(true);
            break;
          case "replaceExisting":
            expect(cache.replaceExisting("original", { weight: 1 })).toBe(true);
            expect(cache.delete("original")).toBe(true);
            break;
          case "prune":
            break;
        }

        expect(cache.size).toBe(op === "prune" ? 1 : 0);

        cache.set("first", { weight: 3 });
        cache.set("second", { weight: 2 });
        expect([...cache.keys()]).toEqual(["first", "second"]);

        cache.set("third", { weight: 2 });
        expect([...cache.keys()]).toEqual(["second", "third"]);
      }
    },
  );

  it("preserves eviction order when replaceExisting updates a mutated entry", () => {
    const cache = new LruCache<{ weight: number }>(10, {
      maxBytes: 5,
      sizeOf: (value) => value.weight,
    });
    const first = { weight: 3 };
    cache.set("first", first);
    cache.set("second", { weight: 2 });
    first.weight = 1;

    expect(cache.replaceExisting("first", { weight: 2 })).toBe(true);
    cache.set("third", { weight: 1 });
    expect([...cache.keys()]).toEqual(["first", "second", "third"]);

    cache.set("fourth", { weight: 2 });
    expect([...cache.keys()]).toEqual(["second", "third", "fourth"]);
  });
});

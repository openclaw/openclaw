import { describe, expect, it } from "vitest";
import { sortJsonValueKeys } from "../../scripts/lib/canonical-json.mjs";

describe("sortJsonValueKeys", () => {
  it("sorts nested keys without mutating the input", () => {
    const input = { z: { d: 1, c: 2 }, a: [{ b: 3, a: 4 }] };

    const result = sortJsonValueKeys(input);

    expect(JSON.stringify(result)).toBe('{"a":[{"a":4,"b":3}],"z":{"c":2,"d":1}}');
    expect(input).toEqual({ z: { d: 1, c: 2 }, a: [{ b: 3, a: 4 }] });
  });

  it("uses the runtime locale ordering", () => {
    const keys = ["z", "ä", "a"];
    const result = sortJsonValueKeys(Object.fromEntries(keys.map((key) => [key, key])));

    expect(Object.keys(result as object)).toEqual(
      keys.toSorted((left, right) => left.localeCompare(right)),
    );
  });
});

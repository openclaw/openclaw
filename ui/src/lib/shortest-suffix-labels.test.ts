import { expect, it } from "vitest";
import { shortestSuffixLabels } from "./shortest-suffix-labels.ts";

it.each([
  [8, 0],
  [256, 0],
  [256, 2],
  [32, 128],
])("bounds segment reads for %i paths with %i shared trailing segments", (count, depth) => {
  let reads = 0;
  const paths = new Map<string, string[]>();
  const shared = Array.from({ length: depth }, (_, i) => `shared-${i}`);
  for (let i = 0; i < count; i++) {
    const parts = [`repo-${i}`, ...shared];
    paths.set(
      parts.join("/"),
      new Proxy(parts, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/u.test(key)) {
            reads++;
          }
          return Reflect.get(target, key, receiver);
        },
      }),
    );
  }

  // Count reads from the original segment arrays, excluding label rendering.
  const labels = shortestSuffixLabels(paths, (_, __, length) => String(length));
  expect([...labels.values()]).toEqual(Array(count).fill(String(depth + 1)));
  expect(reads).toBeGreaterThanOrEqual(count * (depth + 1));
  expect(reads).toBeLessThanOrEqual(2 * count * (depth + 1));
});

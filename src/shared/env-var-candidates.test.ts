import { expect, it } from "vitest";
import { appendUniqueEnvVarCandidates } from "./env-var-candidates.js";

it("stores own buckets for prototype and normal keys while skipping blanks", () => {
  const target: Record<string, string[]> = {};
  const keys = ["constructor", "toString", "valueOf", "__proto__", "openai"];
  for (const key of keys) {
    appendUniqueEnvVarCandidates(target, ` ${key} `, [" A ", "B", "A"]);
    appendUniqueEnvVarCandidates(target, key, ["B", " ", "C"]);
    expect(Object.hasOwn(target, key)).toBe(true);
    expect(target[key]).toEqual(["A", "B", "C"]);
  }
  appendUniqueEnvVarCandidates(target, "   ", ["IGNORED"]);
  appendUniqueEnvVarCandidates(target, "empty", []);
  expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
  expect(Object.keys(target)).toEqual(keys);
});

it("fills an existing writable slot on a sealed target", () => {
  const target: Record<string, string[]> = {};
  Reflect.set(target, "ordinary", undefined);
  Object.seal(target);
  appendUniqueEnvVarCandidates(target, "ordinary", ["A", "B"]);
  expect(target.ordinary).toEqual(["A", "B"]);
});

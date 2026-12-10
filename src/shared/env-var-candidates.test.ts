import { describe, expect, it } from "vitest";
import { appendUniqueEnvVarCandidates } from "./env-var-candidates.js";

describe("appendUniqueEnvVarCandidates", () => {
  it.each(["__proto__", "constructor", "toString"])(
    "creates an own enumerable data property for %s on a plain object",
    (id) => {
      const target: Record<string, string[]> = {};
      const prototypeDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, id);

      appendUniqueEnvVarCandidates(target, id, ["ACME_VAR"]);

      expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(target, id)).toEqual({
        value: ["ACME_VAR"],
        writable: true,
        enumerable: true,
        configurable: true,
      });
      expect(Object.getOwnPropertyDescriptor(Object.prototype, id)).toEqual(prototypeDescriptor);
    },
  );

  it("reuses own arrays and replaces own undefined values on a null-prototype object", () => {
    const target: Record<string, string[]> = Object.create(null);
    const bucket: string[] = [];
    target.prototype = bucket;
    Object.defineProperty(target, "pending", { value: undefined, writable: true });

    appendUniqueEnvVarCandidates(target, " prototype ", [" ACME_FIRST ", "ACME_FIRST", " "]);
    appendUniqueEnvVarCandidates(target, "prototype", [" ACME_FIRST ", "ACME_SECOND"]);
    appendUniqueEnvVarCandidates(target, "pending", ["ACME_THIRD"]);

    expect(Object.getPrototypeOf(target)).toBeNull();
    expect(target.prototype).toBe(bucket);
    expect(bucket).toEqual(["ACME_FIRST", "ACME_SECOND"]);
    expect(target.pending).toEqual(["ACME_THIRD"]);
  });

  it("skips empty owners and key lists and stores an empty bucket for blank candidates", () => {
    const target: Record<string, string[]> = Object.create(null);

    appendUniqueEnvVarCandidates(target, "   ", ["ACME_VAR"]);
    appendUniqueEnvVarCandidates(target, "empty", []);
    appendUniqueEnvVarCandidates(target, "blank", ["  "]);

    expect(Object.getOwnPropertyNames(target)).toEqual(["blank"]);
    expect(target.blank).toEqual([]);
  });
});

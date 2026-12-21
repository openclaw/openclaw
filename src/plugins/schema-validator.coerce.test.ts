import { describe, expect, it } from "vitest";
import {
  coerceSchemaValueToSchema,
  validateJsonSchemaValue,
} from "./schema-validator.js";

describe("coerceSchemaValueToSchema", () => {
  it("coerces string to integer when schema declares integer", () => {
    expect(
      coerceSchemaValueToSchema("30", { type: "integer" } as never),
    ).toBe(30);
  });

  it("coerces string to finite number when schema declares number", () => {
    expect(
      coerceSchemaValueToSchema("0.5", { type: "number" } as never),
    ).toBe(0.5);
  });

  it("coerces negative, decimal, and scientific-notation strings", () => {
    expect(coerceSchemaValueToSchema("-7", { type: "integer" } as never)).toBe(-7);
    expect(coerceSchemaValueToSchema("99999", { type: "integer" } as never)).toBe(99999);
    expect(
      coerceSchemaValueToSchema("30.0", { type: "number" } as never),
    ).toBe(30);
    expect(coerceSchemaValueToSchema("1.5e2", { type: "number" } as never)).toBe(150);
  });

  it("rejects partial / non-numeric strings for integer/number schemas", () => {
    expect(coerceSchemaValueToSchema("abc", { type: "integer" } as never)).toBe("abc");
    expect(coerceSchemaValueToSchema("NaN", { type: "number" } as never)).toBe("NaN");
    expect(coerceSchemaValueToSchema("Infinity", { type: "integer" } as never)).toBe(
      "Infinity",
    );
    expect(coerceSchemaValueToSchema("", { type: "integer" } as never)).toBe("");
    expect(coerceSchemaValueToSchema("0xff", { type: "integer" } as never)).toBe("0xff");
  });

  it("does not coerce a non-safe-integer string when schema is integer", () => {
    // 9007199254740993 exceeds Number.MAX_SAFE_INTEGER; must stay a string
    expect(
      coerceSchemaValueToSchema("9007199254740993", { type: "integer" } as never),
    ).toBe("9007199254740993");
  });

  it("coerces boolean strings when schema declares boolean", () => {
    expect(coerceSchemaValueToSchema("true", { type: "boolean" } as never)).toBe(true);
    expect(coerceSchemaValueToSchema("false", { type: "boolean" } as never)).toBe(false);
    expect(coerceSchemaValueToSchema(1, { type: "boolean" } as never)).toBe(true);
    expect(coerceSchemaValueToSchema(0, { type: "boolean" } as never)).toBe(false);
  });

  it("passes through values whose type already matches", () => {
    expect(coerceSchemaValueToSchema(30, { type: "integer" } as never)).toBe(30);
    expect(coerceSchemaValueToSchema(true, { type: "boolean" } as never)).toBe(true);
  });

  it("returns undefined / null unchanged", () => {
    expect(coerceSchemaValueToSchema(undefined, { type: "integer" } as never)).toBeUndefined();
    expect(coerceSchemaValueToSchema(null, { type: "integer" } as never)).toBeNull();
  });

  it("recurses into nested object properties", () => {
    const schema = {
      type: "object",
      properties: {
        count: { type: "integer" },
        nested: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
        },
      },
    } as never;
    const value = { count: "5", nested: { enabled: "true" } };
    const result = coerceSchemaValueToSchema(value, schema) as {
      count: unknown;
      nested: { enabled: unknown };
    };
    expect(result.count).toBe(5);
    expect(result.nested.enabled).toBe(true);
  });

  it("recurses into array items", () => {
    const schema = { type: "array", items: { type: "integer" } } as never;
    const value = ["1", "2", "3"];
    const result = coerceSchemaValueToSchema(value, schema) as unknown[];
    expect(result).toEqual([1, 2, 3]);
  });

  it("handles schemas without an explicit type (union via properties only)", () => {
    // No top-level type; only nested property schemas. Must not throw.
    const schema = {
      properties: { id: { type: "integer" } },
    } as never;
    const value = { id: "42" };
    const result = coerceSchemaValueToSchema(value, schema) as { id: unknown };
    expect(result.id).toBe(42);
  });
});

describe("validateJsonSchemaValue with string-to-int coercion", () => {
  it("accepts a string integer against an integer schema instead of rejecting", () => {
    const result = validateJsonSchemaValue({
      schema: { type: "integer" },
      value: "30",
      cache: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe(30);
  });

  it("still rejects an unparseable string against an integer schema", () => {
    const result = validateJsonSchemaValue({
      schema: { type: "integer" },
      value: "abc",
      cache: false,
    });
    expect(result.ok).toBe(false);
  });
});

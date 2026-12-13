// Tests JSON UTF-8 byte counting helpers.
import { describe, expect, it, vi } from "vitest";
import {
  boundedJsonUtf8Bytes,
  boundedJsonUtf16Length,
  firstEnumerableOwnKeys,
  jsonUtf8Bytes,
  jsonUtf8BytesOrInfinity,
  stringifyJsonWithUtf8Bytes,
} from "./json-utf8-bytes.js";

function createCircularValue() {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  return circular;
}

describe("jsonUtf8Bytes", () => {
  it.each([
    {
      name: "undefined via string fallback",
      value: undefined,
      expected: Buffer.byteLength("undefined", "utf8"),
    },
    {
      name: "unicode strings",
      value: "🙂",
      expected: Buffer.byteLength(JSON.stringify("🙂"), "utf8"),
    },
  ])("returns utf8 byte length for $name", ({ value, expected }) => {
    expect(jsonUtf8Bytes(value)).toBe(expected);
    expect(stringifyJsonWithUtf8Bytes(value)).toEqual({
      bytes: expected,
      json: JSON.stringify(value),
    });
  });

  it("uses string conversion when JSON serialization throws", () => {
    const value = createCircularValue();
    const bytes = Buffer.byteLength("[object Object]", "utf8");
    expect(jsonUtf8Bytes(value)).toBe(bytes);
    expect(stringifyJsonWithUtf8Bytes(value)).toEqual({ bytes, json: undefined });
  });
});

describe("jsonUtf8BytesOrInfinity", () => {
  it("returns exact JSON byte length for serializable values", () => {
    const value = { a: "x", b: [1, 2, null] };
    expect(jsonUtf8BytesOrInfinity(value)).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
  });

  it.each([createCircularValue(), undefined])(
    "returns infinity for values that cannot be serialized as JSON",
    (value) => {
      expect(jsonUtf8BytesOrInfinity(value)).toBe(Number.POSITIVE_INFINITY);
    },
  );
});

describe("boundedJsonUtf8Bytes", () => {
  it.each([
    { name: "plain object", value: { a: "x", b: [1, 2, null] } },
    { name: "unicode string", value: { value: "🙂" } },
    {
      name: "all JSON control escapes and unescaped Unicode",
      value:
        Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("") +
        '"\\/é中\u007f\u0085\u2028\u2029\ufeff',
    },
    {
      name: "paired and lone surrogates in keys and values",
      value: { "\ud800\ud800\udc00\udfff": "\udc00\ud800\udc00\ud800x\udfff🦞" },
    },
    {
      name: "array holes and undefined",
      value: (() => {
        const value = [undefined, () => undefined] as unknown[];
        value.length = 3;
        return value;
      })(),
    },
    { name: "non-finite numbers", value: [Number.NaN, Number.POSITIVE_INFINITY] },
    { name: "date", value: { at: new Date("2026-04-25T12:00:00.000Z") } },
    {
      name: "omitted properties and escaped keys",
      value: { 'a"\n': "\\", omitted: undefined, fn: () => 1, symbol: Symbol("value") },
    },
    {
      name: "own enumerable properties only",
      value: Object.defineProperties(Object.create({ inherited: "ignored" }), {
        visible: { value: "included", enumerable: true },
        hidden: { value: "ignored", enumerable: false },
      }),
    },
  ])("matches JSON.stringify byte length for $name", ({ value }) => {
    const json = JSON.stringify(value);
    expect(boundedJsonUtf8Bytes(value, 100_000)).toEqual({
      bytes: Buffer.byteLength(json, "utf8"),
      complete: true,
    });
    expect(boundedJsonUtf16Length(value, json.length)).toBe(json.length);
    expect(boundedJsonUtf16Length(value, json.length - 1)).toBeGreaterThan(json.length - 1);
  });

  it("stops once the byte limit is exceeded", () => {
    expect(boundedJsonUtf8Bytes({ value: "x".repeat(50_000) }, 8_192)).toEqual({
      bytes: 8_193,
      complete: false,
    });
  });

  it("rejects over-limit CJK strings before JSON serialization", () => {
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      expect(boundedJsonUtf8Bytes("中".repeat(3_000), 8_192)).toEqual({
        bytes: 8_193,
        complete: false,
      });
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("stops reading object fields once the byte limit is exceeded", () => {
    const later = vi.fn(() => "not visited");
    const value = Object.defineProperty({ first: "x".repeat(100) }, "later", {
      enumerable: true,
      get: later,
    });

    expect(boundedJsonUtf8Bytes(value, 16)).toEqual({ bytes: 17, complete: false });
    expect(later).not.toHaveBeenCalled();
  });

  it.each([
    { name: "circular objects", value: createCircularValue() },
    { name: "BigInt", value: { value: 12n } },
    { name: "custom toJSON", value: { toJSON: () => ({ ok: true }) } },
  ])("marks $name incomplete instead of invoking unsafe JSON serialization", ({ value }) => {
    const result = boundedJsonUtf8Bytes(value, 8_192);
    expect(result.complete).toBe(false);
    expect(result.bytes).toBeGreaterThan(8_192);
  });
});

describe("firstEnumerableOwnKeys", () => {
  it("returns only own enumerable keys up to the limit", () => {
    const inherited = { inherited: true };
    const value = Object.create(inherited) as Record<string, unknown>;
    value.a = 1;
    value.b = 2;
    value.c = 3;
    Object.defineProperty(value, "hidden", { enumerable: false, value: true });

    expect(firstEnumerableOwnKeys(value, 2)).toEqual(["a", "b"]);
    expect(firstEnumerableOwnKeys(value, 10)).toEqual(["a", "b", "c"]);
  });
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isJson5Warm, parseJson5Text, warmJson5 } from "./json5-runtime.ts";

const COMMENTED = '// comment\n{\n  "a": 1, // trailing\n}\n';

describe("json5 runtime boundary", () => {
  it("parses strict JSON on the fast path", () => {
    expect(parseJson5Text('{"a":1}')).toEqual({ a: 1 });
  });

  it("parses JSON5 text once the module is warmed", async () => {
    const loading = warmJson5();
    expect(warmJson5()).toBe(loading);
    const parser = await loading.then((module) => {
      expect(isJson5Warm()).toBe(true);
      expect(parseJson5Text(COMMENTED)).toEqual({ a: 1 });
      return module;
    });
    expect(warmJson5()).toBe(loading);
    expect(parser.parse(COMMENTED)).toEqual({ a: 1 });
    expect(parseJson5Text(COMMENTED)).toEqual({ a: 1 });
  });
});

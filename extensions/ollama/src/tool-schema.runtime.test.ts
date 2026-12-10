// Recursive normalization is asserted at the outgoing stream request in
// stream-runtime.test.ts. Add helper cases here only for distinct root or
// nested-object contracts.
import { describe, expect, it } from "vitest";
import { normalizeOllamaToolSchema } from "./tool-schema.runtime.js";

type Schema = Record<string, unknown>;
const nestingRoutes: Array<{ route: string; wrap: (child: Schema) => Schema }> = [
  { route: "properties", wrap: (child) => ({ type: "object", properties: { child } }) },
  { route: "items", wrap: (child) => ({ type: "array", items: child }) },
  { route: "tuple", wrap: (child) => ({ type: "array", items: [child] }) },
  { route: "anyOf", wrap: (child) => ({ type: "object", anyOf: [child] }) },
  { route: "oneOf", wrap: (child) => ({ type: "object", oneOf: [child] }) },
  { route: "allOf", wrap: (child) => ({ type: "object", allOf: [child] }) },
];

describe("normalizeOllamaToolSchema", () => {
  it("retains the root object fallback when no properties are declared", () => {
    const normalized = normalizeOllamaToolSchema({ type: "object" }, true);
    expect(normalized).toEqual({ type: "object", properties: {} });
  });

  it.each(
    nestingRoutes.flatMap(({ route, wrap }) =>
      (route === "properties" ? [0, 1, 2] : [1, 2]).map((depth) => ({ route, wrap, depth })),
    ),
  )("preserves implicitly open objects through $route at depth $depth", ({ wrap, depth }) => {
    let nested: Schema = { type: "object" };
    for (let level = 0; level < depth; level += 1) {
      nested = wrap(nested);
    }
    const schema = { type: "object", properties: { args: nested } };
    const original = structuredClone(schema);

    expect(normalizeOllamaToolSchema(schema, true)).toStrictEqual(original);
    expect(schema).toStrictEqual(original);
  });

  it("still adds empty properties when additionalProperties is explicitly false", () => {
    expect(
      normalizeOllamaToolSchema({ type: "object", additionalProperties: false }, true),
    ).toEqual({ type: "object", additionalProperties: false, properties: {} });
  });
});

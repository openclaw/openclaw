import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { normalizeOpenAIStrictCompatSchema } from "./openai-tool-schema-compat.js";
import { findOpenAIStrictSchemaViolations } from "./openai-tool-schema.js";
import { projectRuntimeToolInputSchema } from "./tool-schema-json-projection.js";

function objectSchema(properties: Record<string, unknown> = {}) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
const valueObject = () => ({ type: "object", properties: { value: { type: "string" } } });
const literalArray = () => ({ ["__proto__"]: { type: "array" } });
const violations = (schema: unknown) =>
  findOpenAIStrictSchemaViolations(schema, "parameters", { requireObjectRoot: true });

describe("OpenAI strict tool schema detection", () => {
  const pathProperties = { path: { type: "string" } };
  it.each([
    [
      normalizeOpenAIStrictCompatSchema,
      { type: "object", dependencies: { ["__proto__"]: { type: "string", description: null } } },
      { ...objectSchema(), dependencies: { ["__proto__"]: { type: "string" } } },
    ],
    [
      normalizeOpenAIStrictCompatSchema,
      { ...literalArray(), properties: pathProperties, description: null },
      { ...literalArray(), properties: pathProperties, type: "object" },
    ],
  ] as const)("preserves literal keys during normalization %#", (normalize, schema, expected) => {
    const before = structuredClone(schema);
    expect(normalize(schema)).toStrictEqual(expected);
    expect(schema).toStrictEqual(before);
  });

  it("walks named schema maps without treating definition names as keywords", () => {
    const schema = {
      ...objectSchema(),
      $defs: { anyOf: { type: "string" } },
      examples: [{ anyOf: [{ type: "string" }] }],
    };

    expect(violations(schema)).toEqual([]);
  });

  it("walks legacy and content schema applicators", () => {
    const schema = {
      ...objectSchema(),
      dependencies: { mode: ["payload"], payload: valueObject() },
      additionalItems: valueObject(),
      contentSchema: valueObject(),
    };

    expect(violations(schema)).toEqual(
      ["dependencies.payload", "additionalItems", "contentSchema"].flatMap((path) =>
        ["additionalProperties", "required"].map((key) => `parameters.${path}.${key}`),
      ),
    );
  });

  it.each(["^[a-z]+$", "\\(?=a"])("accepts non-lookaround pattern %s", (pattern) => {
    expect(findOpenAIStrictSchemaViolations({ type: "string", pattern }, "value")).toEqual([]);
  });

  it("holds a nullable object key to the object rules", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["args"],
      properties: { args: { type: ["object", "null"], patternProperties: { "^.*$": {} } } },
    };
    expect(findOpenAIStrictSchemaViolations(schema, "parameters")).toContain(
      "parameters.properties.args.additionalProperties",
    );
  });

  it("rejects optional keys, an open root, union keys and untyped values", () => {
    const optional = {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "number" } },
      required: ["path"],
      additionalProperties: false,
    };
    expect(violations(optional)).not.toEqual([]);
    expect(violations(objectSchema({ path: { type: "string" } }))).toEqual([]);
    const open = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
    expect(violations(open)).not.toEqual([]);
    const union = objectSchema({ mode: { anyOf: [{ enum: ["auto"] }, { type: "integer" }] } });
    expect(violations(union)).not.toEqual([]);
    expect(violations(objectSchema({ value: {} }))).not.toEqual([]);
    expect(violations(objectSchema({ limit: { type: ["integer", "null"] } }))).toEqual([]);
  });

  it("strips nested compat null annotations while preserving exotic JSON schemas", () => {
    const typed = { type: null, minLength: 1 };
    const leafSpec = { type: "string", minLength: 1 };
    const ancSpec = { type: "array", items: leafSpec, minItems: 1 };
    const stripped = { a: {}, b: {}, c: { type: null }, undefToJson: {} };
    const proxy = new Proxy({ description: null }, { has: () => expect.fail("has trap") });
    const preserved = {
      empty: {},
      nullType: { type: null },
      anc: Object.assign(Object.create({ toJSON: () => ancSpec }), {
        type: "array",
        items: { description: null },
      }),
      leaf: Object.defineProperty({ description: null }, "toJSON", { value: () => leafSpec }),
      boxedFalse: Object.assign(Object(false), { description: null }),
    };
    const out = normalizeOpenAIStrictCompatSchema({
      type: "object",
      properties: {
        a: { description: null },
        b: { default: null, examples: null, format: null, title: null },
        c: { type: null, description: null },
        undefToJson: Object.defineProperty({ description: null }, "toJSON", { value: undefined }),
        typed,
        proxy,
        ...preserved,
      },
      required: ["anc", "leaf"],
      additionalProperties: { description: null },
    }) as { properties: Record<string, unknown>; additionalProperties: unknown };
    const { proxy: outProxy, ...outProps } = out.properties;
    expect(outProxy).toBe(proxy);
    expect(outProps).toStrictEqual({
      ...stripped,
      typed: { minLength: 1, type: null },
      ...preserved,
    });
    expect(out.additionalProperties).toStrictEqual({});
    for (const [key, ref] of Object.entries(preserved)) {
      expect(out.properties[key]).toBe(ref);
    }
    expect(out.properties.typed).not.toBe(typed);
    expect(normalizeOpenAIStrictCompatSchema({ description: null })).toStrictEqual(objectSchema());

    const projected = projectRuntimeToolInputSchema(out);
    expect(projected).toMatchObject({
      violations: [],
      schema: { properties: { ...stripped, anc: ancSpec, leaf: leafSpec, boxedFalse: false } },
    });
    const schema = projected.schema as Record<string, unknown>;
    const ok = { anc: ["ok"], leaf: "ok" };
    const bads = [{ anc: [] }, { anc: [1] }, { anc: [""] }, { leaf: "" }, { boxedFalse: "nope" }];
    expect(Value.Check(schema, ok)).toBe(true);
    expect(bads.some((patch) => Value.Check(schema, { ...ok, ...patch }))).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { cleanSchemaForGemini } from "./clean-for-gemini.js";

const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "object",
  properties,
  ...extra,
});
const string = { type: "string" };

describe("cleanSchemaForGemini", () => {
  it.each([
    [
      "unmatched required",
      object({ action: string }, { required: ["missing"] }),
      object({ action: string }),
    ],
    ["required without properties", { type: "object", required: ["a"] }, { type: "object" }],
    [
      "null properties and valid siblings",
      object({ bad: { type: "object", properties: null }, good: string }),
      object({ bad: object({}), good: string }),
    ],
    ["nullable", { type: ["string", "null"], description: "x" }, { ...string, description: "x" }],
    ["first type", { type: ["null", "string", "number"], default: "" }, { ...string, default: "" }],
    ["null-only", { type: ["null"], description: "x" }, { description: "x" }],
    ["empty type", { type: [], title: "Empty" }, { title: "Empty" }],
    [
      "empty enum after coercion",
      { type: "integer", enum: [null, undefined, {}] },
      { type: "integer" },
    ],
  ])("%s", (_name, input, expected) => {
    expect(cleanSchemaForGemini(input)).toStrictEqual(expected);
  });

  it.each(["anyOf", "oneOf"])("simplifies %s without losing outer metadata", (keyword) => {
    for (const { variants, expected } of [
      {
        variants: [
          { ...string, const: "a" },
          { ...string, const: "b" },
        ],
        expected: { ...string, enum: ["a", "b"] },
      },
      { variants: [{ type: "null" }, { ...string, description: "inner" }], expected: string },
      { variants: [string, { type: "integer" }], expected: string },
    ]) {
      expect(
        cleanSchemaForGemini({ [keyword]: variants, description: "outer", title: "Choice" }),
      ).toStrictEqual({ ...expected, description: "outer", title: "Choice" });
    }
  });

  it("strips empty required arrays in nested schemas", () => {
    const nested = object({ optional: string });
    expect(
      cleanSchemaForGemini(
        object({ nested: { ...nested, required: [] } }, { required: ["nested"] }),
      ),
    ).toStrictEqual(object({ nested }, { required: ["nested"] }));
  });

  it.each(
    [
      { type: "boolean", value: true, values: [false, true] },
      { type: "integer", value: 7, values: [7, 11] },
      { type: "number", value: 1.5, values: [1.5, 2.25] },
      { type: "string", value: "on", values: ["on", "off"] },
    ].flatMap(({ type, value, values }) =>
      [type, [type, "null"], ["null", type]].flatMap((declaredType, typeForm) =>
        ["const", "enum"].flatMap((literal) =>
          [false, true].map((nested) => ({
            type,
            value,
            values,
            declaredType,
            typeForm,
            literal,
            nested,
          })),
        ),
      ),
    ),
  )(
    "preserves $type while cleaning $literal (typeForm=$typeForm, nested=$nested)",
    ({ type, value, values, declaredType, literal, nested }) => {
      const literalValue = literal === "const" ? value : values;
      const input = {
        type: declaredType,
        [literal]: literalValue,
        title: "Scalar argument",
        description: "Retain the declared scalar family",
        default: value,
      };
      const original = structuredClone(input);
      const expected = {
        type,
        title: "Scalar argument",
        description: "Retain the declared scalar family",
        default: value,
        ...(type === "string" ? { enum: literal === "const" ? [value] : [...values] } : {}),
      };
      const wrap = (leaf: Record<string, unknown>) =>
        nested ? object({ outer: { type: "array", items: object({ value: leaf }) } }) : leaf;

      expect(cleanSchemaForGemini(wrap(input))).toStrictEqual(wrap(expected));
      expect(input).toStrictEqual(original);
    },
  );

  it("preserves the type behind a percent-encoded local schema reference", () => {
    const filter = object({ limit: { type: "number" } });
    expect(
      cleanSchemaForGemini(
        object(
          { filter: { $ref: "#%2F%24defs%2FFilter%7E1value%7E0" } },
          { $defs: { "Filter/value~": filter } },
        ),
      ),
    ).toStrictEqual(object({ filter }));
  });

  it("resolves same-named definitions in the namespace named by each reference", () => {
    expect(
      cleanSchemaForGemini(
        object(
          {
            modern: { $ref: "#/$defs/Value" },
            legacy: { $ref: "#/definitions/Value" },
          },
          { $defs: { Value: string }, definitions: { Value: { type: "integer" } } },
        ),
      ),
    ).toStrictEqual(object({ modern: string, legacy: { type: "integer" } }));
  });

  describe("allOf intersections", () => {
    const integer = { type: "integer" };

    it.each([
      [
        "single branch, merging parent keywords",
        { description: "Args", allOf: [object({ a: string }, { required: ["a"] })] },
        object({ a: string }, { required: ["a"], description: "Args" }),
      ],
      [
        "nested allOf",
        object({
          filter: {
            allOf: [
              { allOf: [object({ x: string })] },
              object({ y: integer }, { required: ["y"] }),
            ],
          },
        }),
        object({ filter: object({ x: string, y: integer }, { required: ["y"] }) }),
      ],
      [
        "object branches behind a $ref, uniting properties and required",
        {
          $defs: { Base: object({ id: string }, { required: ["id"] }) },
          allOf: [{ $ref: "#/$defs/Base" }, object({ note: string }, { required: ["note"] })],
        },
        object({ id: string, note: string }, { required: ["id", "note"] }),
      ],
      [
        "overlapping compatible property",
        {
          allOf: [
            object({ mode: { ...string, description: "Mode" } }),
            object({ mode: { ...string, enum: ["fast", "safe"] } }),
          ],
        },
        object({ mode: { ...string, description: "Mode", enum: ["fast", "safe"] } }),
      ],
      [
        "enum intersection",
        { allOf: [{ ...string, enum: ["a", "b", "c"] }, { enum: ["b", "c", "d"] }] },
        { ...string, enum: ["b", "c"] },
      ],
      [
        "const within an enum",
        { allOf: [{ ...string, const: "x" }, { ...string, enum: ["x", "y"] }] },
        { ...string, enum: ["x"] },
      ],
      ["number and integer", { allOf: [{ type: "number" }, integer] }, integer],
      [
        "a property named allOf",
        { allOf: [object({ allOf: string }, { required: ["allOf"] })] },
        object({ allOf: string }, { required: ["allOf"] }),
      ],
      [
        "a union beside allOf",
        { anyOf: [{ type: "null" }, string], allOf: [{ description: "Optional" }] },
        { ...string, description: "Optional" },
      ],
      [
        "data values that look like schemas",
        object({
          opts: { type: "object", default: { allOf: [1] }, allOf: [object({ a: string })] },
        }),
        object({ opts: object({ a: string }, { default: { allOf: [1] } }) }),
      ],
    ])("flattens %s", (_name, input, expected) => {
      const original = structuredClone(input);
      expect(cleanSchemaForGemini(input)).toStrictEqual(expected);
      expect(input).toStrictEqual(original);
    });

    it.each([
      ["conflicting property types", [object({ count: string }), object({ count: integer })]],
      ["disjoint enums", [{ enum: ["a"] }, { enum: ["b"] }]],
      ["conflicting consts", [{ ...string, const: "x" }, { ...string, const: "y" }]],
      ["disjoint types", [string, integer]],
      [
        "two different unions",
        [{ anyOf: [string, integer] }, { anyOf: [string, { type: "boolean" }] }],
      ],
      [
        "a closed branch and an extra property",
        [object({ a: string }, { additionalProperties: false }), object({ b: string })],
      ],
    ])("keeps allOf instead of widening %s", (_name, branches) => {
      const cleaned = cleanSchemaForGemini(object({ value: { allOf: branches } }));
      expect(cleaned).toMatchObject(object({ value: { allOf: expect.any(Array) } }));
    });
  });

  it("preserves shared definitions across inline and reference traversal", () => {
    const node = object({ next: { $ref: "#/$defs/Node" } });
    expect(
      cleanSchemaForGemini(object({ head: node }, { $defs: { Node: node }, required: ["head"] })),
    ).toStrictEqual(
      object({ head: object({ next: object({ next: {} }) }) }, { required: ["head"] }),
    );
  });
});

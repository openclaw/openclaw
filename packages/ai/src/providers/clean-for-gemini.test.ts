import { describe, expect, it } from "vitest";
import {
  cleanSchemaForGemini,
  shouldPreserveGeminiAdditionalProperties,
} from "./clean-for-gemini.js";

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

  it("preserves shared definitions across inline and reference traversal", () => {
    const node = object({ next: { $ref: "#/$defs/Node" } });
    expect(
      cleanSchemaForGemini(object({ head: node }, { $defs: { Node: node }, required: ["head"] })),
    ).toStrictEqual(
      object({ head: object({ next: object({ next: {} }) }) }, { required: ["head"] }),
    );
  });

  it("preserves additionalProperties and lowers open-record patternProperties for native Gemini", () => {
    const dispatchArgs = {
      type: "object",
      patternProperties: { "^.*$": {} },
      description: "Tool input.",
    };
    const schema = object(
      {
        id: string,
        args: dispatchArgs,
        dotStar: {
          type: "object",
          patternProperties: { ".*": { type: "string", pattern: "^x$" } },
        },
        restrictedPattern: { type: "object", patternProperties: { "^S_": { type: "string" } } },
        closed: object(
          { path: { type: "string", pattern: "^src/" } },
          { additionalProperties: false },
        ),
        openEmpty: { type: "object", additionalProperties: {} },
        openTyped: {
          type: "object",
          additionalProperties: { $ref: "#/$defs/Entry" },
        },
      },
      {
        required: ["id"],
        $defs: {
          Entry: object(
            { value: { type: "string", minLength: 1 } },
            { additionalProperties: false },
          ),
        },
      },
    );

    expect(
      cleanSchemaForGemini(schema, "dispatch_action", { preserveAdditionalProperties: true }),
    ).toStrictEqual(
      object(
        {
          id: string,
          args: { type: "object", description: "Tool input.", additionalProperties: true },
          dotStar: { type: "object", additionalProperties: { type: "string" } },
          restrictedPattern: { type: "object" },
          closed: object({ path: string }, { additionalProperties: false }),
          openEmpty: { type: "object", additionalProperties: true },
          openTyped: {
            type: "object",
            additionalProperties: object({ value: string }, { additionalProperties: false }),
          },
        },
        { required: ["id"] },
      ),
    );

    // Default (Cloud Code Assist) mode keeps stripping both additionalProperties and patternProperties.
    expect(cleanSchemaForGemini(schema, "dispatch_action")).toStrictEqual(
      object(
        {
          id: string,
          args: { type: "object", description: "Tool input." },
          dotStar: { type: "object" },
          restrictedPattern: { type: "object" },
          closed: object({ path: string }),
          openEmpty: { type: "object" },
          openTyped: { type: "object" },
        },
        { required: ["id"] },
      ),
    );
  });

  it("classifies native Gemini JSON Schema transports vs Cloud Code Assist", () => {
    expect(
      shouldPreserveGeminiAdditionalProperties({
        provider: "google",
        modelApi: "google-generative-ai",
      }),
    ).toBe(true);
    expect(
      shouldPreserveGeminiAdditionalProperties({
        provider: "google-vertex",
        modelApi: "google-vertex",
      }),
    ).toBe(true);
    expect(
      shouldPreserveGeminiAdditionalProperties({
        provider: "google",
        modelApi: "google-interactions",
      }),
    ).toBe(true);
    expect(shouldPreserveGeminiAdditionalProperties({ provider: "google" })).toBe(true);
    expect(
      shouldPreserveGeminiAdditionalProperties({
        provider: "google",
        modelApi: "google-gemini-cli",
      }),
    ).toBe(false);
    expect(shouldPreserveGeminiAdditionalProperties({ provider: "google-gemini-cli" })).toBe(false);
    expect(shouldPreserveGeminiAdditionalProperties({ provider: "google-antigravity" })).toBe(
      false,
    );
    expect(
      shouldPreserveGeminiAdditionalProperties({
        provider: "clawrouter",
        modelApi: "openai-completions",
      }),
    ).toBe(false);
  });
});

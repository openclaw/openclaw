import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { validateToolCall } from "@openclaw/llm-core/validation";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { afterEach, beforeEach, assert, describe, expect, it, vi } from "vitest";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../../../src/infra/runtime-worker-url.js";
import { configureAiTransportHost } from "../host.js";
import type { Tool } from "../types.js";
import { normalizeToolParameterSchema as normalize } from "./agent-tools-parameter-schema.js";
import { cleanSchemaForGemini } from "./clean-for-gemini.js";
import {
  cleanSchemaForLlamacppGbnf,
  findLlamacppGbnfSchemaViolations,
} from "./clean-for-llamacpp-gbnf.js";
import { convertResponsesToolPayload as convertTools } from "./openai-responses-tools.js";
import {
  findOpenAIStrictSchemaViolations,
  normalizeOpenAIStrictCompatSchema,
} from "./openai-tool-schema-compat.js";
import { prepareOpenAIToolParameterNormalizer } from "./openai-tool-schema.js";
import { stripUnsupportedSchemaKeywords } from "./schema-keyword-strip.js";
import { toolSchemaDepthEntrypoint } from "./tool-schema-depth-runtime.test-support.js";
import * as schemaDepth from "./tool-schema-depth.js";
import { MAX_TOOL_SCHEMA_DEPTH, truncateToolSchemaDepth } from "./tool-schema-depth.js";
import {
  publishRuntimeToolInputSchema,
  projectRuntimeToolInputSchema,
} from "./tool-schema-json-projection.js";
import { setOwnSchemaProperty } from "./tool-schema-refs.js";

const openai = { modelProvider: "openai" };
const object = (properties: Record<string, unknown>) => ({ type: "object", properties });
const required = (properties: Record<string, unknown>) => ({
  ...object(properties),
  required: Object.keys(properties),
});
const reference = (name: string, table = "$defs") => ({ $ref: `#/${table}/${name}` });
function defined(name: string, definitions: unknown, table = "$defs", target = name) {
  return { ...object({ [name]: reference(target, table) }), [table]: definitions };
}
function validate(parameters: TSchema, args: Record<string, unknown>) {
  return validateToolCall([{ name: "probe", description: "", parameters }], {
    type: "toolCall",
    id: "call",
    name: "probe",
    arguments: args,
  });
}
function closed(properties: Record<string, unknown>, requiredKeys = Object.keys(properties)) {
  return { ...object(properties), required: requiredKeys, additionalProperties: false };
}
function inlined(schema: unknown) {
  const normalized = normalize(schema, openai);
  expect(JSON.stringify(normalized)).not.toContain('"$ref"');
  return normalized;
}
const fields = Object.fromEntries(
  Array.from({ length: 50 }, (_, index) => [`field_${index}`, { type: "string" }]),
);
const detail = closed(fields, ["field_0"]);
const variants = ["page", "claim", "relationship"].map((kind) =>
  closed({ kind: { const: kind }, input: reference("input") }),
);
const batch = {
  ...closed({ items: { type: "array", items: { anyOf: variants } } }),
  $defs: { input: detail },
};

it("reuses depth admission for cached schemas and admits changed identities and provider profiles", () => {
  using depth = vi.spyOn(schemaDepth, "truncateToolSchemaDepth");
  const source = required({ query: { type: "string" } });
  const first = normalize(source);
  const firstBytes = JSON.stringify(first);
  depth.mockClear();
  expect(normalize(source)).toEqual({
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  });
  expect(JSON.stringify(normalize(source))).toBe(firstBytes);
  expect(depth).not.toHaveBeenCalled();

  const replacement = required({ query: { type: "number" } });
  expect(normalize(replacement)).toHaveProperty("properties.query.type", "number");
  expect(depth).toHaveBeenCalledWith(replacement, undefined);
  depth.mockClear();
  normalize(source, { modelProvider: "google" });
  expect(depth).toHaveBeenCalledWith(source, undefined);
  depth.mockClear();
  normalize(source);
  normalize(replacement);
  normalize(source, { modelProvider: "google" });
  expect(depth).not.toHaveBeenCalled();
});

it.each(["$defs", "definitions"])("coerces tool calls without expanding %s", (table) => {
  const ref = (name: string) => ({ $ref: `#/${table}/${name}` });
  const settings = required({ enabled: { type: "boolean" }, count: { type: "integer" } });
  const schema = {
    ...required({ tags: ref("tags"), records: ref("records"), settings: ref("settings") }),
    [table]: {
      tags: { type: "array", items: { type: "string" } },
      records: { type: "array", items: ref("settings") },
      settings,
    },
  };
  const parameters = normalize(schema, openai);
  const before = structuredClone(parameters);
  const args = {
    tags: '["a","b"]',
    records: '[{"enabled":"true","count":"2"}]',
    settings: '{"enabled":"false","count":"3"}',
  };
  const input = structuredClone(args);
  expect(validate(parameters, args)).toEqual({
    tags: ["a", "b"],
    records: [{ enabled: true, count: 2 }],
    settings: { enabled: false, count: 3 },
  });
  expect({ args, parameters }).toEqual({ args: input, parameters: before });
  expect(parameters).toHaveProperty([table, "settings"]);
  expect(parameters).toHaveProperty("properties.tags.$ref", `#/${table}/tags`);
});

it.each(["root id", "nested defs"])("coerces through %s fallback", (shape) => {
  const settings = {
    ...required({ count: { type: "integer" } }),
    ...(shape === "nested defs" ? { $defs: { unused: { type: "string" } } } : {}),
  };
  const parameters = inlined({
    ...defined("settings", { settings }),
    ...(shape === "root id" ? { $id: "https://example.invalid/tool" } : {}),
  });
  expect(validate(parameters, { settings: '{"count":"2"}' })).toEqual({ settings: { count: 2 } });
});

it("inlines malformed and encoded references and removes unused definitions", () => {
  const value = object({ limit: { type: "number" } });
  const stringValue = object({ value: { type: "string" } });
  for (const table of ["$defs", "definitions"]) {
    expect(normalize(defined("value", [{ type: "string" }], table, "0"), openai)).toEqual(
      stringValue,
    );
  }
  const unused = {
    unused: object({ next: reference("large") }),
    large: { ...detail, description: "Unused definition".repeat(400) },
  };
  expect(inlined({ ...structuredClone(stringValue), $defs: unused })).toEqual(stringValue);
  for (const options of [
    { modelProvider: "google", modelId: "gemini-2.5-pro" },
    { modelProvider: "anthropic", modelId: "claude-sonnet-4-6" },
  ]) {
    for (const ref of [
      "#/definitions/Partial<Filter>",
      "#/definitions/Partial%3CFilter%3E",
      "#%2Fdefinitions%2FPartial%3CFilter%3E",
    ]) {
      const schema = {
        ...required({ filter: { $ref: ref } }),
        definitions: { "Partial<Filter>": value },
      };
      expect(normalize(schema, options)).toEqual(required({ filter: value }));
    }
  }
});

it("keeps an enum beside $ref when inlining a Responses tool parameter", () => {
  const schema = {
    ...closed({ value: { ...reference("value"), description: "Value", enum: ["red", "blue"] } }),
    $defs: { value: { type: "string", maxLength: 10 } },
  };
  const normalized = normalize(schema, openai);
  expect(normalized).toHaveProperty("properties.value.$ref", "#/$defs/value");
  const tools = [{ name: "ref", description: "", parameters: normalized }];
  const [tool] = convertTools(tools, { strict: false });
  expect(tool).toMatchObject({
    strict: false,
    parameters: object({
      value: { type: "string", maxLength: 10, description: "Value", enum: ["red", "blue"] },
    }),
  });
  expect(JSON.stringify(tool)).not.toContain('"$ref"');
  expect(tool?.parameters).not.toHaveProperty("$defs");
});

it("validates fields from both the referenced object and the properties beside $ref", () => {
  const parameters = normalize({
    ...required({
      weather: {
        ...reference("place"),
        properties: { unit: { ...reference("unit"), enum: ["C", "K"] } },
        required: ["unit"],
      },
    }),
    $defs: {
      place: required({ city: { type: "string" } }),
      unit: { type: "string", enum: ["C", "F"] },
    },
  });
  const weather = { city: "Paris", unit: "C" };
  expect(validate(parameters, { weather })).toEqual({ weather });
  expect(() => validate(parameters, { weather: { unit: "C" } })).toThrow(/city/);
  expect(() => validate(parameters, { weather: { city: "Paris" } })).toThrow(/unit/);
  expect(() => validate(parameters, { weather: { ...weather, unit: "F" } })).toThrow(/unit/);
  expect(() => validate(parameters, { weather: { ...weather, unit: "K" } })).toThrow(/unit/);
});

it.each(["anyOf", "oneOf"])("keeps a required reference beside a root %s", (keyword) => {
  const parameters = normalize({
    ...reference("place"),
    $defs: { place: { ...required({ city: { type: "string" } }), maxProperties: 2 } },
    [keyword]: ["C", "F"].map((unit) => required({ unit: { const: unit } })),
  });
  const weather = { city: "Paris", unit: "C" };
  expect(validate(parameters, weather)).toEqual(weather);
  expect(() => validate(parameters, { unit: "C" })).toThrow(/city/);
  expect(() => validate(parameters, { city: "Paris" })).toThrow(/unit/);
  expect(() => validate(parameters, { ...weather, extra: true })).toThrow();
});

it.each(["anyOf", "oneOf"])("ignores false when counting required %s fields", (keyword) => {
  const parameters = normalize({
    [keyword]: [false, required({ city: { type: "string" } })],
  });
  expect(validate(parameters, { city: "Oslo" })).toEqual({ city: "Oslo" });
  expect(() => validate(parameters, {})).toThrow(/city/);
});

it.each(["anyOf", "oneOf"])(
  "checks a required-only branch of an open root %s before dispatch",
  (keyword) => {
    const schema = {
      type: "object",
      [keyword]: [required({ city: { type: "string" } }), { required: ["country"] }],
    };
    const parameters = normalize(schema);
    expect(() => validate(parameters, {})).toThrow();
    for (const args of [{ city: "Oslo" }, { country: "NO" }]) {
      expect(validate(parameters, args)).toEqual(args);
    }
    const validator = Compile(parameters);
    expect(validator.Check({ city: "Oslo", country: "NO" })).toBe(keyword === "anyOf");
    expect(validator.Check({ city: 1, country: "NO" })).toBe(true);
    const [tool] = convertTools([{ name: "weather", description: "", parameters }]);
    expect(tool).toHaveProperty("parameters.properties.city");
    expect(tool).toHaveProperty("parameters.properties.country");
    expect(tool).not.toHaveProperty("parameters." + keyword);
    const filtered = normalize(parameters, {
      modelCompat: { unsupportedToolSchemaKeywords: ["allOf", "not"] },
    });
    expect(Compile(filtered).Check({})).toBe(false);
  },
);

it("keeps the difference between one and multiple matching object alternatives", () => {
  const place = required({ city: { type: "string" } });
  for (const alternative of [{}, true, { type: ["object", "null"] }]) {
    const branches = [place, alternative];
    const any = Compile(normalize({ type: "object", anyOf: branches }));
    const one = Compile(normalize({ type: "object", oneOf: branches }));
    for (const value of [{}, { city: 1 }]) {
      expect(any.Check(value)).toBe(true);
      expect(one.Check(value)).toBe(true);
    }
    expect(any.Check({ city: "Oslo" })).toBe(true);
    expect(one.Check({ city: "Oslo" })).toBe(false);
  }
});

it.each([{}, true, required({})])(
  "advertises optional fields beside %j without requiring their values",
  (empty) => {
    const parameters = normalize({
      ...reference("place"),
      $defs: { place: required({ city: { type: "string" } }) },
      anyOf: [
        required({ unit: { type: "string", enum: ["C", "F"], description: "Temperature scale" } }),
        empty,
      ],
    });
    const city = { city: "Paris" };
    expect(validate(parameters, city)).toEqual(city);
    expect(Compile(parameters).Check({ ...city, unit: 1 })).toBe(true);
    expect(() => validate(parameters, { unit: "C" })).toThrow(/city/);
    const [tool] = convertTools([{ name: "forecast", description: "", parameters }], {
      strict: false,
    });
    expect(tool).toHaveProperty("parameters.properties.unit", {
      description: "Temperature scale",
      examples: ["C", "F"],
    });
  },
);

describe("filtered Responses parameter constraints", () => {
  const text = { type: "string" };
  function project(schema: TSchema, unsupportedToolSchemaKeywords = ["allOf"]) {
    return normalize(schema, { modelCompat: { unsupportedToolSchemaKeywords } });
  }

  it.each([{}, true])("keeps optional branch fields evaluated beside %j", (empty) => {
    const parameters = project({
      ...required({ id: text }),
      unevaluatedProperties: false,
      anyOf: [empty, { properties: { city: text } }],
    });
    expect(parameters).toHaveProperty("properties.city", text);
    const validator = Compile(parameters);
    expect(validator.Check({ id: "1", city: "Oslo" })).toBe(true);
    expect(validator.Check({ id: "1" })).toBe(true);
    expect(validator.Check({ id: "1", city: 1 })).toBe(false);
    expect(validator.Check({ id: "1", extra: true })).toBe(false);
  });

  it("counts pattern matches from a successful branch before closing the root", () => {
    const validator = Compile(
      project({
        ...required({ id: text }),
        unevaluatedProperties: false,
        anyOf: [{}, { patternProperties: { "^x-": text } }],
      }),
    );
    expect(validator.Check({ id: "1", "x-city": "Oslo" })).toBe(true);
    expect(validator.Check({ id: "1", "x-city": 1 })).toBe(false);
    expect(validator.Check({ id: "1", city: "Oslo" })).toBe(false);
  });

  it("intersects numeric choices before a Responses filter drops allOf", () => {
    const parameters = project({
      ...required({ level: { ...reference("level"), enum: [2, 3] } }),
      $defs: { level: { type: "integer", enum: [1, 2] } },
    });
    expect(parameters).toHaveProperty("properties.level.enum", [2]);
    expect(validate(parameters, { level: 2 })).toEqual({ level: 2 });
    for (const level of [1, 3]) {
      expect(() => validate(parameters, { level })).toThrow(/level/);
    }
  });

  it("accepts a name evaluated by a pattern even when a different branch narrows it", () => {
    const validator = Compile(
      project({
        ...required({ id: text }),
        unevaluatedProperties: false,
        anyOf: [
          { patternProperties: { "^ci": text } },
          { properties: { city: { const: "Paris" } } },
        ],
      }),
    );
    expect(validator.Check({ id: "1", city: "Oslo" })).toBe(true);
    expect(validator.Check({ id: "1", city: "Paris" })).toBe(true);
    expect(validator.Check({ id: "1", other: "Oslo" })).toBe(false);
  });

  it("does not evaluate names from a failed branch", () => {
    const validator = Compile(
      project({
        ...required({ id: text }),
        unevaluatedProperties: false,
        anyOf: [{}, required({ city: text, country: text })],
      }),
    );
    expect(validator.Check({ id: "1", city: "Oslo" })).toBe(false);
    expect(validator.Check({ id: "1", city: "Oslo", country: "NO" })).toBe(true);
    expect(validator.Check({ id: "1" })).toBe(true);
  });

  it("keeps both city patterns and the fallback for an unevaluated name", () => {
    const parameters = project({
      ...required({ id: text }),
      unevaluatedProperties: { type: "number" },
      anyOf: [{}, ...["^O", "^P"].map((pattern) => required({ city: { ...text, pattern } }))],
    });
    const validator = Compile(parameters);
    for (const city of ["Oslo", "Paris", 1]) {
      expect(validator.Check({ id: "1", city })).toBe(true);
    }
    expect(validator.Check({ id: "1", city: "London" })).toBe(false);
  });

  it("ignores a Draft-07 identifier beside a reference before filtering the reference", () => {
    const parameters = project(
      {
        ...required({ language: { ...reference("Locale", "definitions"), $id: "locale" } }),
        $schema: "http://json-schema.org/draft-07/schema#",
        definitions: { Locale: { ...text, enum: ["en", "en-US"] } },
      },
      ["$ref"],
    );
    expect(parameters).toHaveProperty("properties.language.enum", ["en", "en-US"]);
    expect(Compile(parameters).Check({ language: "xx" })).toBe(false);
  });

  it.each([{}, { description: "Location" }])(
    "keeps split required and properties members with %j",
    (meta) => {
      const parameters = project({
        ...required({ weather: { ...reference("place"), minProperties: 1 } }),
        $defs: {
          place: {
            type: "object",
            unevaluatedProperties: false,
            allOf: [{ ...meta, properties: { city: text } }, { required: ["city"] }],
          },
        },
      });
      expect(parameters).toHaveProperty("properties.weather.required", ["city"]);
      const validator = Compile(parameters);
      expect(validator.Check({ weather: { city: "Oslo" } })).toBe(true);
      expect(validator.Check({ weather: { unit: "C" } })).toBe(false);
    },
  );

  it.each(["additionalProperties", "unevaluatedProperties"])(
    "keeps limits on known names when %s excludes an extension",
    (closedBy) => {
      const parameters = project({
        ...required({
          weather: { ...reference("place"), properties: { city: { maxLength: 2 }, unit: text } },
        }),
        $defs: { place: { ...required({ city: text }), [closedBy]: false } },
      });
      const validator = Compile(parameters);
      expect(validator.Check({ weather: { city: "Oslo" } })).toBe(false);
      expect(validator.Check({ weather: { city: "NY" } })).toBe(true);
      expect(validator.Check({ weather: { city: "NY", unit: "C" } })).toBe(false);
      expect(parameters).toHaveProperty("properties.weather.properties.city.maxLength", 2);
    },
  );

  it("ignores Draft-07 sibling assertions when a recursive reference is cut off", () => {
    const node = reference("Node", "definitions");
    const parameters = project({
      ...required({ node }),
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: { Node: object({ next: { ...node, required: ["city"], description: "Next" } }) },
    });
    expect(Compile(parameters).Check({ node: { next: {} } })).toBe(true);
    expect(parameters).toHaveProperty("properties.node.properties.next", { description: "Next" });
  });

  it.each([
    ["minimum", "maximum"],
    ["exclusiveMinimum", "exclusiveMaximum"],
  ])("keeps the tighter %s and %s on each side of a reference", (lower, upper) => {
    const parameters = project({
      ...required({ count: { ...reference("Count"), [lower]: -2, [upper]: 5 } }),
      $defs: { Count: { type: "integer", [lower]: 1, [upper]: 10 } },
    });
    const validator = Compile(parameters);
    expect(validator.Check({ count: 3 })).toBe(true);
    expect(validator.Check({ count: 7 })).toBe(false);
    expect(validator.Check({ count: 0 })).toBe(false);
    expect(validator.Check({ count: 5 })).toBe(upper === "maximum");
    expect(parameters).toHaveProperty("properties.count", {
      type: "integer",
      [lower]: 1,
      [upper]: 5,
    });
  });
});

it.each(["anyOf", "oneOf"])(
  "keeps later %s alternatives callable on a declared field",
  (keyword) => {
    const parameters = normalize({
      ...object({ city: { type: "string", minLength: 3 } }),
      [keyword]: ["^P", "^O"].map((pattern) => required({ city: { type: "string", pattern } })),
    });
    for (const city of ["Paris", "Oslo"]) {
      expect(validate(parameters, { city })).toEqual({ city });
    }
    for (const city of ["Os", "Berlin"]) {
      expect(() => validate(parameters, { city })).toThrow(/city/);
    }
    expect(() => validate(parameters, {})).toThrow(/city/);
  },
);

it("keeps the closed set of names when a pattern admits a union field", () => {
  const root = {
    ...closed({ id: { type: "string" } }),
    patternProperties: { "^ci": { type: "string" } },
  };
  for (const key of ["city", "other"]) {
    const parameters = normalize(
      { ...root, anyOf: ["Paris", "Oslo"].map((value) => required({ [key]: { const: value } })) },
      { modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] } },
    );
    const validator = Compile(parameters);
    expect(validator.Check({ id: "1", [key]: "Oslo" })).toBe(key === "city");
    expect(validator.Check({ id: "1" })).toBe(false);
    expect(validator.Check({ [key]: "Paris" })).toBe(false);
  }
});

it("keeps the additional property type on unmatched union fields alongside a pattern", () => {
  for (const key of ["city", "other"]) {
    const parameters = normalize(
      {
        type: "object",
        patternProperties: { "^ci": { type: "string" } },
        additionalProperties: { type: "number" },
        if: { not: { required: ["count"] } },
        else: { required: ["total"] },
        not: { required: ["forbidden"] },
        anyOf: ["Paris", "Oslo"].map((value) => required({ [key]: { const: value } })),
      },
      { modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] } },
    );
    const validator = Compile(parameters);
    expect(validator.Check({ [key]: "Oslo" })).toBe(key === "city");
    expect(validator.Check({ [key]: "Oslo", count: 1, total: 2 })).toBe(key === "city");
    expect(validator.Check({ [key]: "Oslo", count: 1 })).toBe(false);
    expect(validator.Check({ [key]: "Oslo", forbidden: 1 })).toBe(false);
    expect(validator.Check({ [key]: "London" })).toBe(false);
    expect(validator.Check({ [key]: "Oslo", total: "two" })).toBe(false);
  }
});

it("does not expand a referenced enum with the alternatives of a root union", () => {
  const parameters = normalize({
    ...reference("place"),
    $defs: { place: required({ city: { type: "string", enum: ["Paris", "Rome"] } }) },
    anyOf: ["Paris", "Oslo"].map((city) => required({ city: { const: city } })),
  });
  expect(validate(parameters, { city: "Paris" })).toEqual({ city: "Paris" });
  expect(() => validate(parameters, { city: "Oslo" })).toThrow(/city/);
  expect(() => validate(parameters, { city: "Rome" })).toThrow(/city/);
});

it("keeps the original constraints when a provider strips allOf", () => {
  const parameters = normalize(
    {
      ...required({
        place: {
          ...reference("place"),
          properties: { city: { minLength: 2 }, unit: { type: "string" } },
          required: ["city", "unit"],
        },
        code: { ...reference("code"), maxLength: 2, enum: ["en", "zh", "en-US"] },
      }),
      $defs: {
        place: {
          ...required({ city: { type: "string", minLength: 1 } }),
          additionalProperties: true,
        },
        code: { type: "string", maxLength: 5, enum: ["en", "fr", "en-US"] },
      },
    },
    { modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] } },
  );
  const place = { city: "Paris", unit: "C" };
  expect(validate(parameters, { place, code: "en" })).toEqual({ place, code: "en" });
  expect(() => validate(parameters, { place: { unit: "C" }, code: "en" })).toThrow(/city/);
  expect(() => validate(parameters, { place: { city: "Paris" }, code: "en" })).toThrow(/unit/);
  expect(() => validate(parameters, { place: { ...place, city: "P" }, code: "en" })).toThrow(
    /city/,
  );
  expect(() => validate(parameters, { place, code: "en-US" })).toThrow(/code/);
  expect(() => validate(parameters, { place, code: "zh" })).toThrow(/code/);
  expect(() => validate(parameters, { place, code: "fr" })).toThrow(/code/);
});

it("projects referenced allOf fields before applying the OpenAI compatibility filter", () => {
  const location = {
    ...object({ city: { type: "string" } }),
    allOf: [{ properties: { country: { type: "string" } } }],
    unevaluatedProperties: false,
  };
  const parameters = normalize(
    {
      ...required({
        weather: { ...reference("place"), minProperties: 2, unevaluatedProperties: false },
      }),
      $defs: { place: location },
    },
    { ...openai, modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] } },
  );
  const weather = { city: "Oslo", country: "Norway" };
  expect(validate(parameters, { weather })).toEqual({ weather });
  expect(() => validate(parameters, { weather: { city: "Oslo" } })).toThrow();
  expect(() => validate(parameters, { weather: { ...weather, other: true } })).toThrow();
});

it.each([
  { name: "open sibling", extra: {}, sibling: { unevaluatedProperties: true } },
  {
    name: "nested alternatives",
    extra: { anyOf: [{ required: ["city"] }, { required: ["country"] }] },
    sibling: { properties: { unit: { type: "string" } } },
  },
])("keeps a closed target with $name before and after filtering allOf", ({ extra, sibling }) => {
  const place = {
    ...object({ city: { type: "string" }, country: { type: "string" } }),
    ...extra,
    unevaluatedProperties: false,
  };
  const schema = {
    ...required({ weather: { ...reference("place"), ...sibling } }),
    $defs: { place },
  };
  for (const unsupportedToolSchemaKeywords of [[], ["allOf"]]) {
    const validator = Compile(
      normalize(schema, { modelCompat: { unsupportedToolSchemaKeywords } }),
    );
    expect(validator.Check({ weather: { city: "Oslo" } })).toBe(true);
    expect(validator.Check({ weather: { country: "Norway" } })).toBe(true);
    expect(validator.Check({ weather: {} })).toBe(!("anyOf" in extra));
    expect(validator.Check({ weather: { city: "Oslo", extra: true } })).toBe(false);
    expect(validator.Check({ weather: { city: "Oslo", unit: "C" } })).toBe(false);
  }
});

it("resolves identical reference fragments in different schema resources", () => {
  const local = reference("Locale", "definitions");
  const parameters = normalize({
    ...required({ billing: local }),
    $schema: "https://json-schema.org/draft/2020-12/schema",
    definitions: {
      Locale: {
        ...required({ code: { ...local, maxLength: 2 } }),
        $id: "https://example.invalid/billing",
        $schema: "http://json-schema.org/draft-07/schema#",
        definitions: { Locale: { type: "string", enum: ["en", "en-US"] } },
      },
    },
  });
  const validator = Compile(parameters);
  expect(validator.Check({ billing: { code: "en-US" } })).toBe(true);
  expect(validator.Check({ billing: { code: "xx" } })).toBe(false);
});

it("keeps fields evaluated by sibling allOf when the reference closes array items", () => {
  const city = { type: "string" };
  const schema = {
    ...required({
      weather: {
        ...reference("place"),
        allOf: [{ properties: { city } }],
        unevaluatedProperties: false,
      },
    }),
    $defs: { place: { type: ["object", "array"], unevaluatedItems: false } },
  };
  for (const unsupportedToolSchemaKeywords of [[], ["allOf"]]) {
    const parameters = normalize(schema, { modelCompat: { unsupportedToolSchemaKeywords } });
    const input = { weather: { city: "Oslo" } };
    expect(validate(parameters, input)).toEqual(input);
    const validator = Compile(parameters);
    expect(validator.Check({ weather: { city: 1 } })).toBe(false);
    expect(validator.Check({ weather: { other: "Oslo" } })).toBe(false);
    expect(validator.Check({ weather: [] })).toBe(true);
    expect(validator.Check({ weather: ["C"] })).toBe(false);
    expect(parameters).toHaveProperty("properties.weather.properties.city", city);
  }
});

it("keeps a tuple declared by sibling allOf when the reference limits object fields", () => {
  const text = { type: "string" };
  const schema = {
    ...required({
      values: {
        ...reference("list"),
        allOf: [{ prefixItems: [text] }],
        unevaluatedItems: false,
      },
    }),
    $defs: { list: { type: ["object", "array"], unevaluatedProperties: text } },
  };
  for (const unsupportedToolSchemaKeywords of [[], ["allOf"]]) {
    const parameters = normalize(schema, { modelCompat: { unsupportedToolSchemaKeywords } });
    const validator = Compile(parameters);
    expect(validator.Check({ values: ["C"] })).toBe(true);
    expect(validator.Check({ values: ["C", "F"] })).toBe(false);
    expect(validator.Check({ values: { extra: 1 } })).toBe(false);
    expect(parameters).toHaveProperty("properties.values.prefixItems", [text]);
  }
});

it("does not open a referenced array while evaluating object fields in a sibling branch", () => {
  const text = { type: "string" };
  const parameters = normalize({
    ...required({
      weather: {
        ...reference("place"),
        anyOf: [{}, { properties: { city: text }, prefixItems: [text] }],
        unevaluatedProperties: false,
      },
    }),
    $defs: {
      place: { type: ["object", "array"], properties: { country: text }, unevaluatedItems: false },
    },
  });
  const input = { weather: { city: "Oslo", country: "NO" } };
  expect(validate(parameters, input)).toEqual(input);
  expect(() => validate(parameters, { weather: { other: "Oslo" } })).toThrow();
  expect(() => validate(parameters, { weather: ["C"] })).toThrow();
});

it("tracks evaluated object keys independently of array items across a reference", () => {
  const input = { type: ["object", "array"] };
  const text = { type: "string" };
  const parameters = normalize({
    ...object({
      weather: { ...reference("place"), properties: { unit: text }, unevaluatedProperties: false },
      values: { ...reference("list"), prefixItems: [text], unevaluatedItems: false },
    }),
    $defs: {
      place: { ...input, properties: { city: text }, required: ["city"], unevaluatedItems: false },
      list: { ...input, unevaluatedProperties: text },
    },
  });
  const validator = Compile(parameters);
  expect(validator.Check({ weather: { city: "Oslo", unit: "C" } })).toBe(true);
  expect(validator.Check({ weather: { city: "Oslo", extra: true } })).toBe(false);
  expect(validator.Check({ weather: [] })).toBe(true);
  expect(validator.Check({ weather: ["C"] })).toBe(false);
  expect(parameters).toHaveProperty("properties.values.prefixItems", [text]);
  expect(validator.Check({ values: ["C"] })).toBe(true);
  expect(validator.Check({ values: ["C", "F"] })).toBe(false);
  expect(validator.Check({ values: { extra: true } })).toBe(false);
});

it("does not turn missing items into an evaluation of every array entry under a reference", () => {
  const parameters = normalize({
    ...object({
      weather: {
        ...reference("place"),
        properties: { unit: { type: "string" } },
        unevaluatedProperties: false,
      },
      unrelated: { type: "array" },
    }),
    $defs: {
      place: {
        anyOf: [{ type: "object" }, { type: "array" }],
        properties: { city: { type: "string" } },
        unevaluatedItems: false,
      },
    },
  });
  const validator = Compile(parameters);
  const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
  expect(tool).toHaveProperty("parameters.properties.unrelated.items", {});
  expect(tool).toHaveProperty("parameters.properties.weather.unevaluatedItems", false);
  expect(tool).toHaveProperty("parameters.properties.weather.anyOf.1", {
    type: "array",
    items: {},
  });
  expect(tool).toHaveProperty("parameters.properties.weather.maxItems", 0);
  expect(parameters).toHaveProperty("properties.weather.anyOf.1", { type: "array" });
  expect(validator.Check({ weather: { city: "Oslo", unit: "C" } })).toBe(true);
  expect(validator.Check({ weather: [] })).toBe(true);
  expect(validator.Check({ weather: ["C"] })).toBe(false);
});

it("keeps an OpenAI array definition from evaluating items constrained at its reference site", () => {
  const parameters = normalize(
    {
      ...object({
        values: {
          ...reference("list"),
          prefixItems: [{ type: "string" }],
          unevaluatedItems: false,
        },
      }),
      $defs: { list: { type: "array" } },
    },
    openai,
  );
  const validator = Compile(parameters);
  expect(validator.Check({ values: ["C"] })).toBe(true);
  expect(validator.Check({ values: ["C", "F"] })).toBe(false);
  expect(parameters).not.toHaveProperty("$defs.list.items");
  expect(parameters).not.toHaveProperty("properties.values.items");
});

it("applies root unevaluatedProperties after union branches have evaluated their fields", () => {
  const parameters = normalize(
    {
      ...required({ id: { type: "string" } }),
      unevaluatedProperties: false,
      anyOf: ["Paris", "Oslo"].map((city) => required({ city: { const: city } })),
    },
    { modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] } },
  );
  const validator = Compile(parameters);
  expect(validator.Check({ id: "1", city: "Oslo" })).toBe(true);
  expect(validator.Check({ id: "1", city: "Rome" })).toBe(false);
  expect(validator.Check({ id: "1", city: "Oslo", extra: true })).toBe(false);
  expect(validator.Check({ id: "1" })).toBe(false);
});

it("keeps unevaluatedProperties scoped to the definition that declared it", () => {
  const place = required({ city: { type: "string" } });
  const weather = { ...reference("place"), properties: { unit: { type: "string" } } };
  const options = { modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] } };
  const project = (target: TSchema, field: TSchema) =>
    Compile(
      normalize(
        {
          ...required({ weather: field }),
          $defs: { place: target },
        },
        options,
      ),
    );
  const closedDefinition = project({ ...place, unevaluatedProperties: false }, weather);
  const extended = project(place, { ...weather, unevaluatedProperties: false });
  const input = { weather: { city: "Paris", unit: "C" } };
  expect(closedDefinition.Check({ weather: { city: "Paris" } })).toBe(true);
  expect(closedDefinition.Check(input)).toBe(false);
  for (const target of [
    { ...place, additionalProperties: false },
    { ...place, unevaluatedProperties: false, anyOf: [{ required: ["city"] }] },
  ]) {
    const closedBoth = project(target, { ...weather, unevaluatedProperties: false });
    expect(closedBoth.Check({ weather: { city: "Paris" } })).toBe(true);
    expect(closedBoth.Check(input)).toBe(false);
    expect(closedBoth.Check({ weather: { unit: "C" } })).toBe(false);
  }
  expect(extended.Check(input)).toBe(true);
  expect(extended.Check({ weather: { unit: "C" } })).toBe(false);
});

it("declares array items without consuming the index tested by another alternative", () => {
  const text = { type: "string" };
  const schemas = [[text], [text, { type: "number" }]];
  const tags = {
    anyOf: schemas.map((prefixItems) => ({ type: "array", prefixItems })),
    unevaluatedItems: false,
  };
  const [tool] = convertTools([{ name: "tag", description: "", parameters: required({ tags }) }]);
  assert(tool?.parameters);
  const declarations: unknown[] = [];
  JSON.stringify(tool.parameters, (_key, value: unknown) => {
    if (isRecord(value) && value.type === "array") {
      declarations.push(value.items);
    }
    return value;
  });
  expect(declarations).toEqual([{}, {}]);
  const validator = Compile(tool.parameters);
  expect(validator.Check({ tags: ["A", 1] })).toBe(true);
  expect(validator.Check({ tags: ["A", "B"] })).toBe(false);
  expect(validator.Check({ tags: ["A", 1, 2] })).toBe(false);
});

it.each([{ keys: ["not"] }, { keys: ["not", "allOf"] }])(
  "keeps both tuple lengths when Responses excludes $keys",
  ({ keys }) => {
    const text = { type: "string" };
    const first = { type: "array", prefixItems: [text] };
    const second = { type: "array", prefixItems: [text, { type: "number" }] };
    const tags = { anyOf: [first, second], unevaluatedItems: false };
    const project = prepareOpenAIToolParameterNormalizer({ unsupportedToolSchemaKeywords: keys });
    const parameters = project(required({ tags }));
    expect(parameters).toHaveProperty("properties.tags.if", { type: "array", items: {} });
    const scope = keys.includes("allOf") ? "anyOf" : "allOf";
    expect(parameters).toHaveProperty(["properties", "tags", "then", scope, 0], {
      anyOf: [{ prefixItems: first.prefixItems }, { prefixItems: second.prefixItems }],
      unevaluatedItems: false,
    });
    for (const key of keys) {
      expect(JSON.stringify(parameters)).not.toContain(JSON.stringify(key) + ":");
    }
    const validator = Compile(parameters);
    expect(validator.Check({ tags: ["A", 1] })).toBe(true);
    expect(validator.Check({ tags: ["A", "B"] })).toBe(false);
    expect(validator.Check({ tags: ["A", 1, 2] })).toBe(false);
  },
);

it("keeps scalar choices beside nested arrays when Responses excludes not", () => {
  const text = { type: "string" };
  const tuple = { type: "array", prefixItems: [text] };
  const tags = {
    anyOf: [{ anyOf: [tuple, { ...tuple, prefixItems: [text, text] }] }, text],
    unevaluatedItems: false,
  };
  const project = prepareOpenAIToolParameterNormalizer({ unsupportedToolSchemaKeywords: ["not"] });
  const parameters = project(required({ tags }));
  const validator = Compile(parameters);
  for (const value of ["C", ["C"], ["C", "F"]]) {
    expect(validator.Check({ tags: value })).toBe(true);
  }
  for (const value of [1, ["C", 1], ["C", "F", "K"]]) {
    expect(validator.Check({ tags: value })).toBe(false);
  }
  expect(JSON.stringify(parameters)).toContain('"items":{}');
});

it("does not apply a conditional tuple prefix to a shorter array", () => {
  const prefixItems = [{ type: "string" }];
  const tags = { if: { minItems: 2 }, unevaluatedItems: { type: "number" } };
  setOwnSchemaProperty(tags, "then", { type: "array", prefixItems });
  const [tool] = convertTools([{ name: "tag", description: "", parameters: required({ tags }) }]);
  assert(tool?.parameters);
  expect(tool.parameters).toHaveProperty("properties.tags.unevaluatedItems", { type: "number" });
  expect(tool.parameters).not.toHaveProperty("properties.tags.prefixItems");
  expect(tool.parameters).toHaveProperty("properties.tags.then.prefixItems", prefixItems);
});

it("removes excluded source allOf members without relocating their constraints", () => {
  const schema = {
    unevaluatedItems: false,
    allOf: [{ unevaluatedProperties: false }],
  };
  const stripped = stripUnsupportedSchemaKeywords(schema, new Set(["allOf"]));
  expect(stripped).toEqual({ unevaluatedItems: false });
  expect(schema.allOf).toEqual([{ unevaluatedProperties: false }]);
});

it("preserves the definition's evaluated properties at a second closure", () => {
  const place = required({ city: { type: "string" } });
  for (const rule of [true, false, { type: "number" }]) {
    const schema = {
      ...required({ weather: { ...reference("place"), unevaluatedProperties: false } }),
      $defs: { place: { ...place, unevaluatedProperties: rule } },
    };
    const [tool] = convertTools([{ name: "weather", description: "", parameters: schema }]);
    assert(tool?.parameters);
    expect(tool.parameters).toHaveProperty("properties.weather", {
      ...place,
      unevaluatedProperties: rule,
    });
    for (const parameters of [normalize(schema), tool.parameters]) {
      const validator = Compile(parameters);
      expect(validator.Check({ weather: { city: "Oslo" } })).toBe(true);
      expect(validator.Check({ weather: {} })).toBe(false);
      expect(validator.Check({ weather: { city: "Oslo", extra: 1 } })).toBe(rule !== false);
      expect(validator.Check({ weather: { city: "Oslo", extra: "x" } })).toBe(rule === true);
    }
  }
});

it.each([
  [{}, true],
  [{ const: "en" }, false],
  [{ enum: ["en"] }, false],
  [{ enum: ["en", null] }, true],
] as const)("makes the referenced enum nullable while honoring %j", (constraints, allowsNull) => {
  const schema = {
    ...required({ language: { ...reference("locale"), nullable: true, ...constraints } }),
    $defs: { locale: { type: "string", enum: ["en", "zh"] } },
  };
  const local = normalize(schema);
  const [tool] = convertTools([{ name: "lookup", description: "", parameters: schema }]);
  assert(tool?.parameters);
  for (const parameters of [local, tool.parameters]) {
    const validator = Compile(parameters);
    expect(validator.Check({ language: null })).toBe(allowsNull);
    expect(validator.Check({ language: "en" })).toBe(true);
    expect(validator.Check({ language: "zh" })).toBe(Object.keys(constraints).length === 0);
    expect(validator.Check({ language: "fr" })).toBe(false);
  }
  if (allowsNull) {
    expect(validate(local, { language: null })).toEqual({ language: null });
  }
});

const lengths = { anyOf: [{ maxLength: 2 }, { maxLength: 3 }] };
it.each([
  [{ nullable: true }, { maxLength: 2 }],
  [{ nullable: true }, lengths],
  [{}, { ...lengths, nullable: true }],
] as const)(
  "keeps a Responses const with definition flags %j and reference constraints %j",
  (flags, constraints) => {
    const parameters = {
      ...required({
        language: { ...reference("locale"), ...constraints },
        fallback: { ...reference("fallback"), ...constraints },
      }),
      $defs: {
        locale: { type: "string", ...flags, const: "en", maxLength: 5 },
        fallback: { type: "string", ...flags, maxLength: 5 },
      },
    };
    const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
    assert(tool?.parameters);
    const validator = Compile(tool.parameters);
    expect(validator.Check({ language: "en", fallback: null })).toBe(true);
    expect(validator.Check({ language: null, fallback: null })).toBe(false);
  },
);

it("keeps additionalProperties scoped to fields declared alongside it", () => {
  const parameters = normalize({
    ...required({ filter: { ...reference("filter"), additionalProperties: false } }),
    $defs: { filter: object({ city: { type: "string" } }) },
  });
  expect(validate(parameters, { filter: {} })).toEqual({ filter: {} });
  expect(() => validate(parameters, { filter: { city: "Paris" } })).toThrow(/filter/);
});

it("keeps batch types through shared normalization and Codex projection", () => {
  expect(JSON.stringify(normalize(batch)).length).toBeGreaterThan(5000);
  const normalized = normalize(batch, openai);
  const projected = projectRuntimeToolInputSchema(normalizeOpenAIStrictCompatSchema(normalized));
  expect(projected).toMatchObject({ violations: [], schema: batch });
  expect(JSON.stringify(projected.schema).length).toBeLessThan(5000);
  expect(normalize(batch, openai)).toBe(normalized);
});

it.each([
  { modelProvider: "gemini" },
  { modelProvider: "anthropic" },
  { modelProvider: "openai", modelCompat: { toolSchemaProfile: "gemini" } },
  { modelProvider: "openai", modelCompat: { toolSchemaProfile: "llamacpp" } },
  { modelProvider: "openai", modelCompat: { unsupportedToolSchemaKeywords: ["$ref"] } },
  { modelProvider: "openai", modelCompat: { unsupportedToolSchemaKeywords: ["$defs"] } },
])("keeps provider fallback: %j", (options) => {
  const normalized = normalize(batch, options);
  expect(normalized).not.toHaveProperty("$defs");
  expect(JSON.stringify(normalized)).not.toContain('"$ref"');
});

it("inlines mixed OpenAPI refs rather than leaving dangling components", () => {
  const normalized = inlined({
    ...batch,
    properties: { ...batch.properties, extra: { $ref: "#/components/schemas/Extra" } },
    components: { schemas: { Extra: { type: "string" } } },
  });
  expect(normalized).not.toHaveProperty("components");
  expect(normalized).toHaveProperty("properties.extra.type", "string");
});

it("preserves ref siblings, legacy definitions, and recursive refs", () => {
  const node = object({
    next: reference("node", "definitions"),
    label: { type: "string", nullable: true },
  });
  const root = { ...reference("node", "definitions"), description: "Root", maxProperties: 2 };
  const schema = { ...object({ node: root }), definitions: { node } };
  const normalized = normalize(schema, openai);
  expect(normalized).toHaveProperty("properties.node", root);
  expect(normalized).toHaveProperty(
    "definitions.node.properties.next",
    reference("node", "definitions"),
  );
  expect(normalized).toHaveProperty("definitions.node.properties.label.type", ["string", "null"]);
});

it("uses the inline path for root, scoped, nullable, and unresolved references", () => {
  const nested = [
    { $id: "https://example.invalid/schema", properties: {} },
    { $defs: { local: { type: "string" } }, properties: { label: { $ref: "#/$defs/local" } } },
    { properties: { label: { $ref: "#/$defs/missing" } } },
    { properties: { label: { $ref: "#/$defs/input", nullable: true } } },
  ].map((extra) =>
    Object.assign({}, batch, {
      properties: { ...batch.properties, extra: { type: "object", ...extra } },
    }),
  );
  for (const schema of [
    { $ref: "#/$defs/input", $defs: { input: detail } },
    { anyOf: [{ $ref: "#/$defs/input" }], $defs: { input: detail } },
    ...nested,
  ]) {
    expect(normalize(schema, openai)).toEqual(normalize(schema));
  }
});

const presetNames = Type.Union([Type.Literal("compact"), Type.Literal("wide")]);
const presets = Type.Object({ action: Type.Literal("preset"), value: presetNames });
const custom = Type.Object({ action: Type.Literal("custom"), value: Type.String() });
const presetInput = (value: string) => ({ action: "preset", value });
const customInput = (value: unknown) => ({ action: "custom", value });
const orders = (first: TSchema, second: TSchema) => [
  [first, second],
  [second, first],
];
const union = (branches: TSchema[], keyword = "anyOf") => ({
  type: "object",
  [keyword]: Type.Union(branches).anyOf,
});
const values = (...alternatives: TSchema[]) =>
  Type.Union(alternatives.map((value) => Type.Object({ value })));
function check(schema: TSchema, accepted: unknown[], rejected: unknown[] = [], provider?: string) {
  const normalized = normalize(schema, { modelProvider: provider });
  const validator = Compile(normalized);
  accepted.forEach((input) => expect(validator.Check(input)).toBe(true));
  rejected.forEach((input) => expect(validator.Check(input)).toBe(false));
  return normalized;
}
it.each([
  ["anyOf", "openai"],
  ["oneOf", "openai"],
  ["anyOf", "google"],
  ["oneOf", "google"],
])("keeps custom strings for %s with %s", (keyword, provider) => {
  for (const branches of orders(presets, custom)) {
    const schema = union(branches, keyword);
    const original = structuredClone(schema);
    check(
      schema,
      [presetInput("compact"), presetInput("wide"), customInput("customer-layout")],
      [{ action: "unknown", value: "compact" }, customInput(42)],
      provider,
    );
    expect(schema).toEqual(original);
  }
});
it("preserves root-union constraints, alternative types, and annotations", () => {
  check(
    { ...union([presets, custom]), properties: { value: presetNames } },
    [customInput("compact")],
    [customInput("customer-layout")],
  );
  for (const value of [
    Type.String({ pattern: "^custom-" }),
    Type.String({ minLength: 20 }),
    Type.Number(),
  ]) {
    const constrained = Type.Object({ action: Type.Literal("custom"), value });
    for (const branches of orders(presets, constrained)) {
      check(union(branches), [presetInput("compact")], [], "google");
    }
  }
  const annotated = check(
    values(
      Type.Literal("compact", { description: "Layout name" }),
      Type.String({ description: "Custom name", default: "custom", examples: ["custom"] }),
      Type.Literal("wide"),
    ),
    [{ value: "customer-layout" }],
  );
  expect(annotated).toHaveProperty("properties.value", {
    type: "string",
    description: "Layout name",
    default: "custom",
    examples: ["custom"],
  });
  check(values(Type.Literal(42), Type.String()), [{ value: 42 }]);
  check(values(Type.Literal("compact"), Type.String(), Type.Literal(42)), [
    { value: "compact" },
    { value: 42 },
  ]);
  check(
    values(presetNames, Type.Union([Type.Literal("custom"), Type.Literal("compact")])),
    ["compact", "wide", "custom"].map((value) => ({ value })),
    [{ value: "unknown" }],
  );
});

describe("schema depth", () => {
  type Schema = Record<string, unknown>;
  const execFileAsync = promisify(execFile);
  function tool(name: string, parameters: Tool["parameters"]): Tool {
    return { name, description: name, parameters };
  }
  const logWarn = vi.fn();
  beforeEach(() => configureAiTransportHost({ logWarn: logWarn.mockClear() }));
  function expectLeaf(input: unknown, depth: number, leaf: unknown = {}, composition = false) {
    let count = 0;
    let schema = input;
    while (isRecord(schema)) {
      const children = composition ? schema.allOf : schema.properties;
      if (!Array.isArray(children) && !isRecord(children)) {
        break;
      }
      schema = Array.isArray(children) ? children[0] : children.next;
      count++;
    }
    expect({ depth: count, leaf: schema }).toEqual({ depth, leaf });
  }

  const objectSchema = (properties: Schema, strict = false) =>
    (strict ? closed : object)(properties);
  const nest = (depth: number, leaf: Schema, wrap: (child: Schema) => Schema): Schema =>
    Array.from({ length: depth }).reduce<Schema>((child) => wrap(child), leaf);
  const nestedSchema = (depth: number, strict = false, leaf: Schema = { type: "string" }) =>
    nest(depth, leaf, (child) => objectSchema({ next: child }, strict));

  afterEach(() => configureAiTransportHost({}));

  it("compiles model-emitted arguments on a cold main-thread stack", async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [...resolveRuntimeWorkerArgv(resolveRuntimeWorkerUrl(toolSchemaDepthEntrypoint))],
      { cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
    );
    expect(stdout).toBe("ok");
  }, 30_000);
  it("Gemini keeps a deep tool schema usable", () => {
    const original = nestedSchema(5000);
    const normalized = cleanSchemaForGemini(original);
    expectLeaf(normalized, MAX_TOOL_SCHEMA_DEPTH + 1);
    expectLeaf(original, 5000, { type: "string" });
    expect(() => JSON.stringify(normalized)).not.toThrow();
  });

  it.each([
    ["published", (schema: unknown) => publishRuntimeToolInputSchema(schema).schema],
    ["compat normalized", normalizeOpenAIStrictCompatSchema],
    ["llama.cpp cleaned", cleanSchemaForLlamacppGbnf],
    ["keyword stripped", (schema: unknown) => stripUnsupportedSchemaKeywords(schema, new Set())],
  ] as const)("marks truncated %s schemas across projection and cache reuse", (_name, prepare) => {
    const parameters = prepare(nestedSchema(5000, true));
    assert(isRecord(parameters));
    const tools = [tool("deep_strict", parameters)];
    for (let index = 0; index < 2; index++) {
      const payload = convertTools(tools, { strict: false });
      expect(payload).toHaveLength(1);
      expect(payload[0]).toMatchObject({ name: "deep_strict", strict: false });
      expect(findOpenAIStrictSchemaViolations(payload[0]?.parameters, "parameters")).toEqual([
        "parameters.depth",
      ]);
    }
  });

  it("counts map and composition containers once while preserving literal data and shallow aliases", () => {
    const shared = nestedSchema(3);
    const nested = nest(5000, shared, (child) => ({ allOf: [child] }));
    const schema = {
      type: "object",
      properties: { short: shared, long: nested },
      default: { properties: nested },
      enum: [{ items: nested }],
    };
    const normalized = truncateToolSchemaDepth(schema);
    assert(isRecord(normalized) && isRecord(normalized.properties));
    expect(normalized.default).toBe(schema.default);
    expect(normalized.enum).toBe(schema.enum);
    expect(normalized.properties.short).toBe(shared);
    expectLeaf(normalized.properties.long, MAX_TOOL_SCHEMA_DEPTH, {}, true);
  });

  it("keeps the last record of a large shallow tool on a route that requires inlining", () => {
    const schema = {
      ...object(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i, reference("pair")]))),
      $defs: { pair: object({ left: reference("data"), right: reference("data") }), data: detail },
    };
    const parameters = normalize(schema, {
      toolName: "inline",
      modelCompat: { unsupportedToolSchemaKeywords: ["$ref"] },
    });
    expect(parameters).toHaveProperty(
      "properties.99.properties.left.properties.field_49.type",
      "string",
    );
    expect(parameters).toHaveProperty("properties.99.properties.right", detail);
    expect(JSON.stringify(parameters)).not.toContain('"$ref"');
    expect(schemaDepth.wasToolSchemaTruncated(parameters)).toBe(false);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("keeps a compact, callable schema when the expansion budget runs out", () => {
    const group = { ...reference("pair"), properties: { right: reference("data") } };
    const schema = {
      ...object(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i, group]))),
      $defs: { pair: required({ left: reference("data") }), data: detail },
    };
    const parameters = normalize(schema, {
      toolName: "grouped",
      modelCompat: { unsupportedToolSchemaKeywords: ["allOf"] },
    });
    expect(parameters).toHaveProperty("properties.99", group);
    expect(parameters).toHaveProperty("$defs.data", detail);
    const record = { field_0: "ok" };
    const args = { 99: { left: record, right: record } };
    expect(validate(parameters, args)).toEqual(args);
    for (const side of ["left", "right"]) {
      expect(() => validate(parameters, { 99: { ...args[99], [side]: {} } })).toThrow(/field_0/);
    }
    expect(schemaDepth.wasToolSchemaTruncated(parameters)).toBe(false);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("limits extra sibling expansion without truncating inline targets", () => {
    const group = { ...reference("pair"), properties: { right: reference("data") } };
    const groups = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i, group]));
    let expansions = 0;
    const data = {
      ...detail,
      get properties() {
        expansions++;
        return fields;
      },
    };
    const schema = {
      ...object({ ...groups, label: { type: "string" } }),
      $defs: { pair: object({ left: reference("data") }), data },
    };
    const options = {
      toolName: "grouped",
      modelCompat: { unsupportedToolSchemaKeywords: ["$ref"] },
    };
    const parameters = normalize(schema, options);
    expect(parameters).toHaveProperty("properties.0.properties.left", detail);
    expect(parameters).toHaveProperty("properties.199.properties.left", detail);
    expect(parameters).toHaveProperty("properties.0.properties.right", detail);
    expect(parameters).toHaveProperty("properties.label.type", "string");
    expect(expansions).toBeLessThan(2 * Object.keys(groups).length);
    expect(schemaDepth.wasToolSchemaTruncated(parameters)).toBe(true);
    expect(normalize(schema, options)).toBe(parameters);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn.mock.calls[0]?.[1]).toContain('Tool "grouped"');
  });

  it("bounds flat reference expansion and reports the named tool once", () => {
    const definitions: Schema = { 0: { type: "string" } };
    for (let depth = 1; depth <= 5000; depth++) {
      definitions[depth] = { $ref: `#/$defs/${depth - 1}` };
    }
    const schema = {
      ...objectSchema({ value: { $ref: "#/$defs/5000" } }, true),
      $defs: definitions,
    };
    const options = { toolName: "reference_tool" };
    const parameters = normalize(schema);
    const truncated = { properties: { value: {} } };
    expect(normalize(schema, options)).toMatchObject(truncated);
    normalize(schema, options);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn.mock.calls[0]?.[1]).toContain('Tool "reference_tool"');
    for (const source of [parameters, { toJSON: () => parameters }]) {
      const tools = [tool("reference_tool", source)];
      for (let index = 0; index < 2; index++) {
        expect(convertTools(tools, { strict: false })).toMatchObject([
          { name: "reference_tool", parameters: truncated, strict: false },
        ]);
      }
    }
  });

  it("keeps deep provider tools and observes source edits and toJSON once per payload", () => {
    let schema = nestedSchema(5000, true);
    const toJSON = vi.fn(() => schema);
    const tools = [tool("deep_tool", { toJSON }), tool("healthy", objectSchema({}))];
    for (let index = 0; index < 2; index++) {
      const payload = convertTools(tools, { strict: false });
      expect(payload.map((entry) => entry.name)).toEqual(["deep_tool", "healthy"]);
      expectLeaf(payload[0]?.parameters, MAX_TOOL_SCHEMA_DEPTH + 1);
    }
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(toJSON).toHaveBeenCalledTimes(2);
    schema = nestedSchema(2, true);
    const recovered = convertTools(tools, { strict: false });
    expectLeaf(recovered[0]?.parameters, 2, { type: "string" });
    expect(toJSON).toHaveBeenCalledTimes(3);
  });

  it("bounds nested toJSON schemas without evaluating getters more than once", () => {
    const schema = nestedSchema(5000);
    const toJSON = vi.fn(() => schema);
    const getProperties = vi.fn(() => ({ payload: { toJSON } }));
    const parameters = { type: "object" };
    Object.defineProperty(parameters, "properties", { enumerable: true, get: getProperties });
    for (let index = 0; index < 2; index++) {
      const payload = convertTools([tool("dynamic", parameters)]);
      expect(payload).toHaveLength(1);
      const result = payload[0]?.parameters;
      expectLeaf(
        isRecord(result) && isRecord(result.properties) ? result.properties.payload : undefined,
        MAX_TOOL_SCHEMA_DEPTH,
      );
    }
    expect(toJSON).toHaveBeenCalledTimes(2);
    expect(getProperties).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it("bounds diagnostic walkers and still rejects raw cycles", () => {
    expect(findLlamacppGbnfSchemaViolations(nestedSchema(5000), "tool")).toEqual([]);
    expect(findOpenAIStrictSchemaViolations(nestedSchema(5000), "tool").length).toBeGreaterThan(0);
    const schema = { type: "object", properties: {} as Schema };
    schema.properties.self = schema;
    expect(() => cleanSchemaForGemini(schema)).toThrow(TypeError);
    expect(() => stripUnsupportedSchemaKeywords(schema, new Set())).toThrow(TypeError);
  });

  it("preserves property dependency names at the schema depth cutoff", () => {
    const leaf = { type: "object", dependencies: { billing: ["creditCard"] } };
    const bounded = normalize(nestedSchema(MAX_TOOL_SCHEMA_DEPTH, false, leaf));
    expectLeaf(bounded, MAX_TOOL_SCHEMA_DEPTH, leaf);
  });
});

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
import { stripUnsupportedSchemaKeywords } from "./schema-keyword-strip.js";
import { toolSchemaDepthEntrypoint } from "./tool-schema-depth-runtime.test-support.js";
import * as schemaDepth from "./tool-schema-depth.js";
import { MAX_TOOL_SCHEMA_DEPTH, truncateToolSchemaDepth } from "./tool-schema-depth.js";
import {
  publishRuntimeToolInputSchema,
  projectRuntimeToolInputSchema,
} from "./tool-schema-json-projection.js";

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

it("retains Responses payload inlining", () => {
  const schema = {
    ...closed({ value: { ...reference("value"), description: "Value" } }),
    $defs: { value: { type: "string", maxLength: 10 } },
  };
  const normalized = normalize(schema, openai);
  expect(normalized).toHaveProperty("properties.value.$ref", "#/$defs/value");
  const tools = [{ name: "ref", description: "", parameters: normalized }];
  const [tool] = convertTools(tools, { strict: false });
  expect(tool).toMatchObject({
    strict: false,
    parameters: object({ value: { type: "string", maxLength: 10, description: "Value" } }),
  });
  expect(JSON.stringify(tool)).not.toContain('"$ref"');
  expect(tool?.parameters).not.toHaveProperty("$defs");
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
it.each(["anyOf", "oneOf"])(
  "accepts either lookup argument when one %s branch only lists required keys",
  (keyword) => {
    const parameters = {
      ...object({ id: Type.String() }),
      [keyword]: [{ required: ["id"] }, required({ query: Type.String() })],
    };
    const normalized = normalize(parameters);
    for (const input of [{ id: "T-42" }, { query: "camera" }]) {
      expect(validate(normalized, input)).toEqual(input);
    }
    const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
    expect(tool?.parameters).toEqual({
      ...object({ id: Type.String(), query: Type.String() }),
      additionalProperties: true,
    });
  },
);

it("keeps root requirements and fields required by every lookup alternative", () => {
  const common = { org: "example", scope: "issues" };
  check(
    {
      ...object({ org: Type.String(), id: Type.String(), query: Type.String() }),
      required: ["org"],
      anyOf: [{ required: ["scope", "id"] }, { required: ["scope", "query"] }],
    },
    [
      { ...common, id: "T-42" },
      { ...common, query: "camera" },
    ],
    [
      { org: "example", id: "T-42" },
      { scope: "issues", query: "camera" },
    ],
  );
});

it("only lets alternatives that accept objects make an argument optional", () => {
  const lookup = required({ query: Type.String() });
  for (const alternative of [
    true,
    {},
    { type: ["object", "null"] },
    { not: { type: "object", minProperties: 2 } },
    { dependentRequired: { id: ["query"] } },
  ]) {
    check({ anyOf: [lookup, alternative] }, [{}]);
  }
  check(
    { anyOf: [lookup, false, { type: "null" }, { const: null }, { enum: [null, "off"] }] },
    [{ query: "camera" }],
    [{}],
  );
});

const closedQuery = { ...object({ query: Type.String() }), additionalProperties: false };

it("preserves a named argument even when its declaring branch cannot match", () => {
  const id = { id: "T-42" };
  const parameters = {
    type: "object",
    additionalProperties: false,
    patternProperties: { "^id$": Type.String() },
    anyOf: [{ required: ["id"] }, { properties: { id: Type.String() }, minProperties: 2 }],
  };
  expect(validate(normalize(parameters), id)).toEqual(id);
  const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
  expect(tool?.parameters).toEqual(closed({ id: Type.String() }));
});

it.each([
  ["nested scalar union", { anyOf: [{ type: "string" }, { type: "null" }] }],
  ["object preset", { const: { query: "recent" } }],
  ["mixed enum", { enum: [null, { query: "recent", limit: 1 }, { query: "all" }] }],
  ["nested preset", { oneOf: [{ type: "number" }, { const: { query: "all" } }] }],
  ["combined constraints", { allOf: [{ type: "object" }, { required: ["query"] }] }],
  ["negated object type", { not: { type: "object" } }],
  ["negated wildcard", { not: true }],
  ["two overlapping object wildcards", { oneOf: [true, { type: "object" }] }],
  ["negated type union", { not: { anyOf: [{ type: "object" }, { type: "null" }] } }],
  ["negated property prohibition", { not: { properties: { query: false } } }],
  [
    "a nonempty lookup that excludes the other field",
    {
      allOf: [
        { ...closed({ id: Type.String(), query: Type.String() }, []), minProperties: 1 },
        { not: { required: ["id"] } },
      ],
    },
  ],
  ["closed nonempty object", { allOf: [{ ...closedQuery, minProperties: 1 }] }],
  [
    "a declared field forbidden by a pattern",
    {
      allOf: [
        {
          ...closed({ query: Type.String(), id: Type.String() }, []),
          minProperties: 1,
          patternProperties: { "^id$": false },
        },
      ],
    },
  ],
  [
    "an allowed name list that excludes ID",
    { propertyNames: { enum: ["query"] }, minProperties: 1 },
    closed({ id: Type.String(), query: Type.String() }, []),
  ],
  [
    "an ID excluded by a pattern with a numeric suffix",
    { patternProperties: { "^id[0-9]*$": false }, minProperties: 1 },
    closed({ id: Type.String(), query: Type.String() }, []),
  ],
  ["an excluded empty object", { not: { const: {} } }, closedQuery],
  ["an excluded list containing the empty object", { not: { enum: [null, {}] } }, closedQuery],
  [
    "a pattern that rules out all other root fields",
    { patternProperties: { "^i": false }, minProperties: 1 },
    closed({ id: Type.String(), query: Type.String() }, []),
  ],
  [
    "object presets filtered by a sibling choice",
    {
      enum: [{}, { query: "recent" }],
      anyOf: [{ required: ["id"] }, { required: ["query"] }],
    },
  ],
  [
    "an excluded ID preset",
    { enum: [{ id: "T-42" }, { query: "recent" }], not: { const: { id: "T-42" } } },
  ],
  [
    "one extra name allowed by a pattern",
    { ...closedQuery, patternProperties: { "^id$": Type.String() }, minProperties: 2 },
  ],
  [
    "a minimum that needs every allowed property",
    { allOf: [closed({ query: Type.String(), limit: Type.Integer() }, []), { minProperties: 2 }] },
  ],
  ["an impossible property count", { allOf: [{ minProperties: 1 }, { maxProperties: 0 }] }],
  [
    "a nonempty branch that forbids every field",
    { minProperties: 1, patternProperties: { ".*": false } },
  ],
  [
    "a required ID incompatible with the root",
    { allOf: [required({ id: Type.Number() })] },
    object({ id: Type.String() }),
  ],
  [
    "a required ID that depends on query",
    { required: ["id"], dependentRequired: { id: ["query"] } },
  ],
  [
    "a minimum that fills a wide closed root",
    { minProperties: Object.keys(fields).length + 1 },
    closed({ ...fields, query: Type.String() }, []),
  ],
] as const)("keeps query required with %s", (_label, alternative, root?) => {
  const parameters = {
    ...(root ?? { type: "object" }),
    anyOf: [required({ query: Type.String() }), alternative],
  };
  const normalized = normalize(parameters);
  expect(validate(normalized, { query: "camera" })).toEqual({ query: "camera" });
  expect(() => validate(normalized, {})).toThrow(/query/);
  const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
  expect(tool?.parameters?.required).toEqual(["query"]);
});

it("uses the root's allowed fields when checking lookup alternatives", () => {
  check(
    {
      ...closedQuery,
      anyOf: [
        required({ query: Type.String() }),
        { minProperties: 1 },
        { required: ["id"] },
        { enum: [{ id: "T-42" }, { query: "recent" }] },
      ],
    },
    [{ query: "camera" }],
    [{}],
  );
});

it("combines sibling presets before taking common keys in either order", () => {
  const recent = { query: "recent", id: "T-42" };
  for (const allOf of orders({ enum: [{}, recent] }, { enum: [{ id: "T-42" }, recent] })) {
    const parameters = { anyOf: [required({ query: Type.String() }), { allOf }] };
    const normalized = normalize(parameters);
    expect(validate(normalized, recent)).toEqual(recent);
    expect(() => validate(normalized, {})).toThrow(/query/);
    const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
    expect(tool?.parameters?.required).toEqual(["query"]);
  }
});

it("keeps ID lookups usable when only some alternatives require a query", () => {
  const id = { id: "T-42" };
  const nonempty = { ...closed({ query: Type.Literal("recent") }, []), minProperties: 1 };
  for (const alternative of [
    { enum: [{ query: "recent" }, id] },
    { enum: [{}, id], anyOf: [{ required: ["id"] }, { required: ["query"] }] },
    { enum: [{ query: "recent" }, id], not: { const: { id: "T-43" } } },
    { not: { const: {} }, properties: { query: false } },
    { if: { required: ["id"] }, else: false },
    { propertyNames: { enum: ["id"] }, minProperties: 1 },
    { anyOf: [{ type: "null" }, { const: id }] },
    { not: { type: "object", required: ["query"] } },
    { ...nonempty, additionalProperties: true },
    { ...nonempty, patternProperties: { "^id$": Type.String() } },
    { ...nonempty, patternProperties: { "^i": Type.String() } },
    { ...nonempty, properties: { ...nonempty.properties, id: Type.String() } },
  ]) {
    const parameters = {
      ...object({ id: Type.String() }),
      oneOf: [required({ query: Type.String() }), alternative],
    };
    const normalized = normalize(parameters);
    expect(validate(normalized, id)).toEqual({ id: "T-42" });
    expect(validate(normalized, { query: "camera" })).toEqual({ query: "camera" });
    const [tool] = convertTools([{ name: "lookup", description: "", parameters }]);
    expect(tool?.parameters).not.toHaveProperty("required");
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

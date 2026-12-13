import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { validateStructuredOutputSchema } from "../subagents/swarm/swarm-output-schema.js";
import { isToolResultError } from "../tool-result-error.js";
import {
  consumeSwarmStructuredOutput as consume,
  createStructuredOutputTool,
  peekSwarmStructuredOutput as peek,
} from "./structured-output-tool.js";

const runId = "structured-output-tool-test";
const thenKey = ["the", "n"].join("");
const fieldSchema = (key: string, type: string) => ({
  type: "object",
  properties: { [key]: { type } },
  required: [key],
});
const summaryObjectSchema = (maxLength = 10) => ({
  type: "object",
  properties: { summary: { type: "string", maxLength } },
  required: ["summary"],
});
type ToolOptions = Parameters<typeof createStructuredOutputTool>[0];
const countSchema = fieldSchema("count", "number");
function makeTool(options: Partial<ToolOptions> = {}) {
  const tool = createStructuredOutputTool({ runId, schema: countSchema, ...options });
  return { tool, submit: (result: unknown) => tool.execute("call", { result }) };
}
function expectRejected(result: Awaited<ReturnType<ReturnType<typeof makeTool>["submit"]>>) {
  expect(result.details).toMatchObject({ status: "rejected", success: false });
  expect(isToolResultError(result)).toBe(true);
}

describe("structured_output", () => {
  afterEach(() => void consume(runId));

  it.each([{ answer: "yes" }, '{"answer":"yes"}'])("records a valid result %j", async (input) => {
    const { submit } = makeTool({
      schema: { ...fieldSchema("answer", "string"), additionalProperties: false },
    });
    const result = await submit(input);
    expect(isToolResultError(result)).toBe(false);
    expect(consume(runId)).toEqual({ structured: { answer: "yes" }, invalidAttempts: 0 });
  });

  it("preserves unsafe integer literals when decoding a result", async () => {
    const { submit } = makeTool({ schema: { type: "object" } });
    await submit('{"id":9007199254740993}');
    expect(consume(runId)?.structured).toEqual({ id: "9007199254740993" });
  });

  it.each([{ type: "string" }, {}, { anyOf: [{ type: "string" }, { type: "object" }] }])(
    "preserves JSON-looking strings that satisfy schema %j",
    async (schema) => {
      const { submit } = makeTool({ schema });
      const result = '{"answer":"yes"}';
      await submit(result);
      expect(consume(runId)?.structured).toBe(result);
    },
  );

  it.each([
    { count: "bad" },
    "not JSON",
    '{"count":"bad"}',
    '{"count":9007199254740993}',
    JSON.stringify('{"count":3}'),
  ])("nudges once then freezes schemaError for %j", async (result) => {
    const { tool, submit } = makeTool();
    expect(Value.Check(tool.parameters, { result })).toBe(true);
    expect(tool.description).toContain('"count"');
    await expect(submit(result)).rejects.toThrow("Retry once");
    const retry = await submit(result);
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: expect.any(String) });
    const frozen = { ...peek(runId) };
    expect(frozen).toMatchObject({ structured: undefined, invalidAttempts: 2 });
    expect(frozen?.schemaError).toBeTruthy();
    const exhausted = await submit('{"count":3}');
    expectRejected(exhausted);
    expect(exhausted.details).toMatchObject({
      reason: "retry_budget_exhausted",
      error: expect.stringContaining("not evaluated"),
    });
    expect(exhausted.details).not.toHaveProperty("schemaError");
    expect(peek(runId)).toEqual(frozen);
  });

  const fourBranchUnion = [
    { type: "null" },
    { type: "boolean" },
    { type: "array", items: { type: "string" } },
    summaryObjectSchema(),
  ];
  const abcNumbers = {
    properties: { a: { type: "number" }, b: { type: "number" }, c: { type: "number" } },
  };
  const abcConstAnyOf = {
    anyOf: [{ const: { a: 1, b: 2, c: 3 } }, { const: { a: 4, b: 5, c: 6 } }],
  };

  it.each<[string, Record<string, unknown>, boolean]>([
    ["object schema", summaryObjectSchema(), true],
    [
      "nullable type-array object schema",
      { ...summaryObjectSchema(), type: ["object", "null"] },
      true,
    ],
    [
      "null-first type-array object schema",
      { ...summaryObjectSchema(), type: ["null", "object"] },
      false,
    ],
    ["anyOf nullable object schema", { anyOf: [summaryObjectSchema(), { type: "null" }] }, true],
    [
      "anyOf object schema with disabled false branch",
      { anyOf: [summaryObjectSchema(), false] },
      true,
    ],
    [
      "anyOf object schema with leading disabled false branch",
      { anyOf: [false, summaryObjectSchema()] },
      false,
    ],
    [
      "anyOf object schema with const null branch",
      { anyOf: [summaryObjectSchema(), { const: null }] },
      true,
    ],
    ["object-last four-branch anyOf schema", { anyOf: fourBranchUnion }, false],
    [
      "wrapped-sibling four-branch anyOf schema",
      {
        anyOf: [
          { allOf: [{ type: "null" }] },
          { allOf: [{ type: "boolean" }] },
          { allOf: [{ type: "array" }] },
          summaryObjectSchema(),
        ],
      },
      false,
    ],
    [
      "allOf-wrapped object-last four-branch anyOf schema",
      { allOf: [{ anyOf: fourBranchUnion }] },
      false,
    ],
    [
      "object-last four-branch same-type const anyOf schema",
      {
        anyOf: [
          { const: { kind: "a" } },
          { const: { kind: "b" } },
          { const: { kind: "c" } },
          summaryObjectSchema(),
        ],
      },
      false,
    ],
    ["oneOf nullable object schema", { oneOf: [summaryObjectSchema(), { type: "null" }] }, true],
    [
      "oneOf object schema with disabled false branch",
      { oneOf: [summaryObjectSchema(), false] },
      true,
    ],
    ["object-last four-branch oneOf schema", { oneOf: fourBranchUnion }, false],
  ])("surfaces decoded field diagnostics for %s", async (label, schema, matchDirectOrder) => {
    const invalid = { summary: "longer than ten characters" };
    const expected = "summary: must not have more than 10 characters";
    const runPair = async (id: string, input: unknown) => {
      const tool = createStructuredOutputTool({ runId: id, schema });
      const firstErr = await tool
        .execute("first", { result: input })
        .catch((e: unknown) => String(e));
      const retry = await tool.execute("retry", { result: input });
      consume(id);
      return { firstErr, retry };
    };
    const enc = await runPair(`${runId}-enc-${label}`, JSON.stringify(invalid));
    expect(enc.firstErr).toContain(expected);
    expectRejected(enc.retry);
    expect((enc.retry.details as { schemaError?: string }).schemaError).toContain(expected);
    if (matchDirectOrder) {
      const dir = await runPair(`${runId}-dir-${label}`, invalid);
      expect(enc.firstErr).toBe(dir.firstErr);
      expect(enc.retry.details).toEqual(dir.retry.details);
    }
    const { submit } = makeTool({ schema });
    await expect(submit(JSON.stringify(invalid))).rejects.toThrow(expected);
    expect((await submit(JSON.stringify({ summary: "short" }))).details).toEqual({
      status: "recorded",
    });
    expect(consume(runId)).toEqual({ structured: { summary: "short" }, invalidAttempts: 0 });
  });

  const requiredConstExpected =
    '<root>: must be equal to constant (allowed: {"a":1,"b":2,"c":3}); <root>: must be equal to constant (allowed: {"a":4,"b":5,"c":6}); <root>: must match a schema in anyOf';
  const maxPropsSchema = { type: "object", maxProperties: 1, allOf: [abcNumbers] };
  const literalRootSchema = {
    anyOf: [
      ...fourBranchUnion.slice(0, 3),
      {
        type: "object",
        properties: { "<root>": { type: "string", maxLength: 10 } },
        required: ["<root>"],
      },
    ],
  };

  const abcInvalid = { a: "x", b: "y", c: "z" };
  const abcInvalidJson = JSON.stringify(abcInvalid);
  it.each<[string, Record<string, unknown>, unknown, string]>([
    [
      "direct maxProperties + allOf",
      maxPropsSchema,
      abcInvalid,
      "<root>: must not have more than 1 properties",
    ],
    [
      "encoded maxProperties + allOf",
      maxPropsSchema,
      abcInvalidJson,
      "<root>: must not have more than 1 properties",
    ],
    [
      "direct allOf required const anyOf",
      { allOf: [abcConstAnyOf, abcNumbers] },
      abcInvalid,
      requiredConstExpected,
    ],
    [
      "encoded allOf required const anyOf",
      { type: "object", allOf: [abcConstAnyOf, abcNumbers] },
      abcInvalidJson,
      requiredConstExpected,
    ],
    [
      "encoded wrapped nullable union with inner required const",
      {
        allOf: [
          { anyOf: [{ type: "object", allOf: [abcConstAnyOf, abcNumbers] }, { type: "null" }] },
        ],
      },
      abcInvalidJson,
      requiredConstExpected,
    ],
    [
      "encoded literal <root> property in object-last union",
      literalRootSchema,
      JSON.stringify({ "<root>": "longer than ten characters" }),
      "<root>: must not have more than 10 characters",
    ],
    [
      "malformed JSON for object schema",
      summaryObjectSchema(),
      "not JSON",
      "<root>: must be object",
    ],
    [
      "numeric JSON scalar for string minLength",
      { type: "string", minLength: 4 },
      "12",
      "<root>: must not have fewer than 4 characters",
    ],
    [
      "numeric JSON scalar for nullable string minLength",
      { type: ["string", "null"], minLength: 4 },
      "12",
      "<root>: must not have fewer than 4 characters",
    ],
    [
      "JSON object string for string minLength",
      { type: "string", minLength: 20 },
      '{"a":1}',
      "<root>: must not have fewer than 20 characters",
    ],
    [
      "overlapping string oneOf inside outer anyOf with object branch",
      {
        anyOf: [
          { oneOf: [{ type: "string" }, { type: "string", minLength: 1 }] },
          summaryObjectSchema(2),
        ],
      },
      '{"summary":"abc"}',
      "<root>: must match exactly one schema in oneOf",
    ],
    [
      "failed conditional then string constraint inside outer anyOf",
      {
        anyOf: [
          { if: { type: "string" }, [thenKey]: { minLength: 20 }, else: false },
          summaryObjectSchema(2),
        ],
      },
      '{"summary":"abc"}',
      '<root>: must match "then" schema',
    ],
    [
      "string const branch inside outer anyOf with object branch",
      { anyOf: [{ const: "NONE" }, summaryObjectSchema(2)] },
      '{"summary":"abc"}',
      '<root>: must be equal to constant (allowed: "NONE")',
    ],
  ])("preserves expected diagnostic for %s", async (_label, schema, input, expected) => {
    const { submit } = makeTool({ schema });
    await expect(submit(input)).rejects.toThrow(expected);
    const retry = await submit(input);
    expectRejected(retry);
    expect((retry.details as { schemaError?: string }).schemaError).toContain(expected);
  });

  it.each([{ result: ["one", "two"] }, { result: '["one","two"]' }])(
    "accepts arrays (%j)",
    async ({ result }) => {
      const arraySchema = { type: "array", items: { type: "string" } };
      expect(validateStructuredOutputSchema(arraySchema)).toBeUndefined();
      const { submit } = makeTool({ schema: arraySchema });
      await expect(submit(result)).resolves.toBeDefined();
      expect(peek(runId)?.structured).toEqual(["one", "two"]);
    },
  );

  it("resumes the one-retry budget from durable state", async () => {
    const persist = vi.fn<NonNullable<ToolOptions["onStateChange"]>>();
    const first = makeTool({ onStateChange: persist });
    await expect(first.submit({ count: "bad" })).rejects.toThrow("Retry once");
    consume(runId);
    const restored = makeTool({ initialState: persist.mock.calls[0]?.[0] });
    expectRejected(await restored.submit({ count: "still bad" }));
    expect(peek(runId)?.invalidAttempts).toBe(2);
  });

  it("preserves the retry budget when asynchronously persisting an invalid retry fails", async () => {
    const persist = vi.fn();
    const { submit } = makeTool({ onStateChange: persist });
    await expect(submit({ count: "bad" })).rejects.toThrow("Retry once");
    const previous = { ...peek(runId) };
    const gate = createEnteredGate();
    persist.mockImplementationOnce(async () => {
      await gate.wait();
      throw new Error("storage unavailable");
    });
    const rejected = expect(submit({ count: "still bad" })).rejects.toThrow(
      "Failed to persist structured_output: storage unavailable",
    );
    await gate.entered;
    try {
      expect(peek(runId)).toEqual(previous);
    } finally {
      gate.release();
    }
    await rejected;
    expect(peek(runId)).toEqual(previous);

    const corrected = { count: 2 };
    expect((await submit(corrected)).details).toEqual({ status: "recorded" });
    expect(peek(runId)).toEqual({ structured: corrected, invalidAttempts: 0 });
    expect(persist).toHaveBeenLastCalledWith({ structured: corrected, invalidAttempts: 0 });
    await expect(submit({ count: 3 })).rejects.toThrow("already recorded");
    expect(consume(runId)?.structured).toEqual(corrected);
  });

  it("publishes one acknowledged result when tool calls overlap", async () => {
    const gate = createEnteredGate();
    const persist = vi.fn(gate.wait);
    const { submit } = makeTool({ schema: {}, onStateChange: persist });
    const first = submit({ answer: "first" });
    await gate.entered;
    const duplicate = expect(submit({ answer: "second" })).rejects.toThrow("already recorded");
    try {
      expect(peek(runId)).toBeUndefined();
      expect(persist).toHaveBeenCalledOnce();
    } finally {
      gate.release();
    }
    expect((await first).details).toEqual({ status: "recorded" });
    await duplicate;
    expect(peek(runId)?.structured).toEqual({ answer: "first" });
    expect(persist).toHaveBeenCalledOnce();
  });
});

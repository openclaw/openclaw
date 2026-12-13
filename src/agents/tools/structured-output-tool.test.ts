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

  it.each([
    ["object schema", summaryObjectSchema(), true],
    [
      "nullable type-array object schema",
      { ...summaryObjectSchema(), type: ["object", "null"] },
      true,
    ],
    [
      "null-first type-array object schema",
      { ...summaryObjectSchema(), type: ["null", "object"] },
      true,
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
      true,
    ],
    [
      "anyOf object schema with const null branch",
      { anyOf: [summaryObjectSchema(), { const: null }] },
      true,
    ],
    [
      "object-last four-branch anyOf schema",
      {
        anyOf: [
          { type: "null" },
          { type: "boolean" },
          { type: "array", items: { type: "string" } },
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
    [
      "object-last four-branch oneOf schema",
      {
        oneOf: [
          { type: "null" },
          { type: "boolean" },
          { type: "array", items: { type: "string" } },
          summaryObjectSchema(),
        ],
      },
      false,
    ],
    [
      "nested union field with leading type branches",
      {
        type: "object",
        properties: {
          summary: {
            anyOf: [
              { type: "null" },
              { type: "boolean" },
              { type: "array" },
              { type: "string", maxLength: 10 },
            ],
          },
        },
        required: ["summary"],
      },
      false,
    ],
  ])(
    "matches direct and JSON-encoded field diagnostics for %s",
    async (label, schema, directFieldErrorInCap) => {
      const invalid = { summary: "longer than ten characters" };
      const directTool = createStructuredOutputTool({ runId: `${runId}-direct-${label}`, schema });
      const encodedTool = createStructuredOutputTool({
        runId: `${runId}-encoded-${label}`,
        schema,
      });
      let directFirstError = "";
      let encodedFirstError = "";
      try {
        await directTool.execute("first", { result: invalid });
      } catch (error) {
        directFirstError = String(error);
      }
      try {
        await encodedTool.execute("first", { result: JSON.stringify(invalid) });
      } catch (error) {
        encodedFirstError = String(error);
      }
      if (directFieldErrorInCap) {
        expect(directFirstError).toContain("summary: must not have more than 10 characters");
      } else {
        expect(directFirstError).not.toContain("summary: must not have more than 10 characters");
      }
      expect(encodedFirstError).toContain("summary: must not have more than 10 characters");

      const directRetry = await directTool.execute("retry", { result: invalid });
      const encodedRetry = await encodedTool.execute("retry", {
        result: JSON.stringify(invalid),
      });
      expectRejected(directRetry);
      expectRejected(encodedRetry);
      expect((encodedRetry.details as { schemaError?: string }).schemaError).toContain(
        "summary: must not have more than 10 characters",
      );
      consume(`${runId}-direct-${label}`);
      consume(`${runId}-encoded-${label}`);

      const { submit } = makeTool({ schema });
      await expect(submit(JSON.stringify(invalid))).rejects.toThrow(
        "summary: must not have more than 10 characters",
      );
      expect((await submit(JSON.stringify({ summary: "short" }))).details).toEqual({
        status: "recorded",
      });
      expect(consume(runId)).toEqual({ structured: { summary: "short" }, invalidAttempts: 0 });
    },
  );

  it.each([
    [
      "malformed JSON for object schema",
      summaryObjectSchema(),
      "not JSON",
      "<root>: must be object",
    ],
    [
      "numeric JSON scalar for string minLength schema",
      { type: "string", minLength: 4 },
      "12",
      "<root>: must not have fewer than 4 characters",
    ],
    [
      "numeric JSON scalar for nullable string minLength schema",
      { type: ["string", "null"], minLength: 4 },
      "12",
      "<root>: must not have fewer than 4 characters",
    ],
    [
      "JSON object string for string minLength schema",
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
      "failed conditional then string constraint inside outer anyOf with object branch",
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
  ])("preserves raw validation diagnostic for %s", async (_label, schema, input, expected) => {
    const { submit } = makeTool({ schema });
    await expect(submit(input)).rejects.toThrow(expected);
    const retry = await submit(input);
    expectRejected(retry);
    expect((retry.details as { schemaError?: string }).schemaError).toContain(expected);
  });

  it("keeps same-type constant branches from hiding the field error", async () => {
    const { submit } = makeTool({
      schema: {
        anyOf: [
          { const: { kind: "a" } },
          { const: { kind: "b" } },
          { const: { kind: "c" } },
          summaryObjectSchema(),
        ],
      },
    });
    const result = JSON.stringify({ summary: "hello world" });
    const expected = "summary: must not have more than 10 characters";
    await expect(submit(result)).rejects.toThrow(expected);
    const retry = await submit(result);
    expectRejected(retry);
    expect((retry.details as { schemaError?: string }).schemaError).toContain(expected);
  });

  it("keeps a genuine oneOf overlap authoritative when the decoded value is also a string", async () => {
    const { submit } = makeTool({
      schema: {
        oneOf: [
          { type: "string", minLength: 5 },
          { type: "string", minLength: 6 },
        ],
      },
    });
    const result = JSON.stringify("1234");
    const expected = "<root>: must match exactly one schema in oneOf";
    await expect(submit(result)).rejects.toThrow(expected);
    const retry = await submit(result);
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: expected });
  });

  it("keeps the raw string length constraint authoritative", async () => {
    const { submit } = makeTool({
      schema: { type: "string", minLength: 2, maxLength: 2 },
    });
    const result = JSON.stringify("a");
    const expected = "<root>: must not have more than 2 characters";
    await expect(submit(result)).rejects.toThrow(expected);
    const retry = await submit(result);
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: expected });
  });

  it("keeps a genuine oneOf overlap visible when an object branch also fails", async () => {
    const { submit } = makeTool({
      schema: {
        oneOf: [
          { type: "string", minLength: 5 },
          { type: "string", minLength: 6 },
          {
            type: "object",
            properties: {
              a: { type: "number" },
              b: { type: "number" },
              c: { type: "number" },
            },
            required: ["a", "b", "c"],
          },
        ],
      },
    });
    const result = JSON.stringify({ a: "x", b: "x", c: "x" });
    const expected = "<root>: must match exactly one schema in oneOf";
    await expect(submit(result)).rejects.toThrow(expected);
    const retry = await submit(result);
    expectRejected(retry);
    const schemaError = (retry.details as { schemaError: string }).schemaError;
    expect(schemaError).toContain(expected);
  });

  it("uses the exact valuePath for a field named <root>", async () => {
    const { submit } = makeTool({
      schema: {
        type: "object",
        properties: { "<root>": { type: "number" } },
        required: ["<root>"],
      },
    });
    const result = JSON.stringify({ "<root>": "bad" });
    await expect(submit(result)).rejects.toThrow("<root>: must be number");
    const retry = await submit(result);
    expectRejected(retry);
    expect(retry.details).toMatchObject({
      schemaError: expect.stringContaining("<root>: must be number"),
    });
  });

  it("keeps a standalone const constraint visible within the error limit", async () => {
    const { submit } = makeTool({
      schema: {
        type: "object",
        properties: {
          status: { const: "ok" },
          a: { type: "number" },
          b: { type: "number" },
          c: { type: "number" },
        },
        required: ["status", "a", "b", "c"],
      },
    });
    const invalid = { status: "retry", a: "x", b: "x", c: "x" };
    const expected = 'status: must be equal to constant (allowed: "ok")';
    await expect(submit(invalid)).rejects.toThrow(expected);
    const retry = await submit(invalid);
    expectRejected(retry);
    expect((retry.details as { schemaError?: string }).schemaError).toContain(expected);
  });

  it("keeps a field constant visible inside a matching union branch", async () => {
    const { submit } = makeTool({
      schema: {
        anyOf: [
          {
            type: "object",
            properties: {
              status: { const: "ok" },
              a: { type: "number" },
              b: { type: "number" },
              c: { type: "number" },
            },
            required: ["status", "a", "b", "c"],
          },
          { type: "null" },
        ],
      },
    });
    const invalid = { status: "retry", a: "x", b: "x", c: "x" };
    const expected = 'status: must be equal to constant (allowed: "ok")';
    await expect(submit(invalid)).rejects.toThrow(expected);
    const retry = await submit(invalid);
    expectRejected(retry);
    expect((retry.details as { schemaError?: string }).schemaError).toContain(expected);
  });

  it("keeps original ordering for direct and actionable aggregate for encoded required unions", async () => {
    const schema = {
      type: "object",
      properties: {
        status: { anyOf: [{ type: "boolean" }, { type: "number" }] },
        a: { type: "number" },
        b: { type: "number" },
        c: { type: "number" },
      },
      required: ["status", "a", "b", "c"],
    };
    const invalid = { status: "retry", a: "x", b: "x", c: "x" };
    const { submit } = makeTool({ schema });
    await expect(submit(invalid)).rejects.toThrow("status: must be boolean");
    const retry = await submit(invalid);
    expectRejected(retry);
    const schemaError = (retry.details as { schemaError: string }).schemaError;
    expect(schemaError).toContain("status: must be boolean");
    expect(schemaError).toContain("status: must be number");

    const encodedTool = createStructuredOutputTool({
      runId: `${runId}-encoded-required-union`,
      schema,
    });
    await expect(encodedTool.execute("first", { result: JSON.stringify(invalid) })).rejects.toThrow(
      "status: must match a schema in anyOf",
    );
    const encodedRetry = await encodedTool.execute("retry", {
      result: JSON.stringify(invalid),
    });
    expectRejected(encodedRetry);
    expect((encodedRetry.details as { schemaError: string }).schemaError).toContain(
      "status: must match a schema in anyOf",
    );
    consume(`${runId}-encoded-required-union`);
  });

  it("keeps array item union errors scoped to their own index after decoding", async () => {
    const { submit } = makeTool({
      schema: {
        type: "array",
        items: { anyOf: [{ type: "number" }, summaryObjectSchema()] },
      },
    });
    const overlong = { summary: "longer than ten characters" };
    const encoded = JSON.stringify(["retry", overlong, overlong, overlong]);
    await expect(submit(encoded)).rejects.toThrow("must match a schema in anyOf");
    const retry = await submit(encoded);
    expectRejected(retry);
    const schemaError = (retry.details as { schemaError: string }).schemaError;
    expect(schemaError).toContain("must match a schema in anyOf");
    expect(schemaError).toContain("summary: must not have more than 10 characters");
  });

  it("keeps forbidden property errors visible within the error limit after decoding", async () => {
    const { submit } = makeTool({
      schema: {
        type: "object",
        properties: {
          extra: false,
          a: { type: "number" },
          b: { type: "number" },
          c: { type: "number" },
        },
      },
    });
    const encoded = JSON.stringify({ extra: 1, a: "x", b: "x", c: "x" });
    await expect(submit(encoded)).rejects.toThrow("extra:");
    const retry = await submit(encoded);
    expectRejected(retry);
    expect((retry.details as { schemaError: string }).schemaError).toContain("extra:");
  });

  it("demotes allOf-wrapped union alternatives before the field limit", async () => {
    const { submit } = makeTool({
      schema: {
        anyOf: [
          { allOf: [{ type: "null" }] },
          { allOf: [{ type: "boolean" }] },
          { allOf: [{ type: "array", items: { type: "string" } }] },
          summaryObjectSchema(),
        ],
      },
    });
    const invalid = { summary: "longer than ten characters" };
    await expect(submit(JSON.stringify(invalid))).rejects.toThrow(
      "summary: must not have more than 10 characters",
    );
    const retry = await submit(JSON.stringify(invalid));
    expectRejected(retry);
    expect((retry.details as { schemaError?: string }).schemaError).toContain(
      "summary: must not have more than 10 characters",
    );
  });

  it("keeps the matching branch's field type error within the error limit", async () => {
    const schema = {
      anyOf: [
        { type: "null" },
        { type: "boolean" },
        { type: "array" },
        {
          type: "object",
          properties: { summary: { type: "number" } },
          required: ["summary"],
        },
      ],
    };
    const invalid = { summary: "bad" };
    const directTool = createStructuredOutputTool({ runId: `${runId}-direct-type`, schema });
    const encodedTool = createStructuredOutputTool({ runId: `${runId}-encoded-type`, schema });
    let directFirstError = "";
    let encodedFirstError = "";
    try {
      await directTool.execute("first", { result: invalid });
    } catch (error) {
      directFirstError = String(error);
    }
    try {
      await encodedTool.execute("first", { result: JSON.stringify(invalid) });
    } catch (error) {
      encodedFirstError = String(error);
    }
    expect(directFirstError).not.toContain("summary: must be number");
    expect(encodedFirstError).toContain("summary: must be number");

    const directRetry = await directTool.execute("retry", { result: invalid });
    const encodedRetry = await encodedTool.execute("retry", { result: JSON.stringify(invalid) });
    expectRejected(directRetry);
    expectRejected(encodedRetry);
    expect((encodedRetry.details as { schemaError?: string }).schemaError).toContain(
      "summary: must be number",
    );
    consume(`${runId}-direct-type`);
    consume(`${runId}-encoded-type`);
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

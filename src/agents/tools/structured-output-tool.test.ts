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
const fieldSchema = (key: string, type: string) => ({
  type: "object",
  properties: { [key]: { type } },
  required: [key],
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
    ["direct object", { summary: "longer than ten characters" }],
    ["JSON-encoded object", JSON.stringify({ summary: "longer than ten characters" })],
  ])("reports the field-level maxLength error for a %s result", async (_kind, result) => {
    const schema = {
      type: "object",
      properties: { summary: { type: "string", maxLength: 10 } },
      required: ["summary"],
    };
    const { submit } = makeTool({ schema });
    const expected = "summary: must not have more than 10 characters";
    await expect(submit(result)).rejects.toThrow(expected);
    const retry = await submit(result);
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: expected });
  });

  it.each([
    [
      "nullable type",
      {
        type: ["object", "null"],
        properties: { summary: { type: "string", maxLength: 10 } },
        required: ["summary"],
      },
    ],
    [
      "oneOf object/null",
      {
        oneOf: [
          {
            type: "object",
            properties: { summary: { type: "string", maxLength: 10 } },
            required: ["summary"],
          },
          { type: "null" },
        ],
      },
    ],
  ])("matches the direct diagnostic for a JSON-encoded %s", async (_kind, schema) => {
    const result = { summary: "longer than ten characters" };
    const direct = makeTool({ schema });
    await expect(direct.submit(result)).rejects.toThrow(
      "summary: must not have more than 10 characters",
    );
    const directRetry = await direct.submit(result);
    expectRejected(directRetry);
    consume(runId);

    const encoded = makeTool({ schema });
    await expect(encoded.submit(JSON.stringify(result))).rejects.toThrow(
      "summary: must not have more than 10 characters",
    );
    const encodedRetry = await encoded.submit(JSON.stringify(result));
    expectRejected(encodedRetry);
    const encodedSchemaError = (encodedRetry.details as { schemaError: string }).schemaError;
    expect(encodedSchemaError).toContain("summary: must not have more than 10 characters");
    expect(encodedSchemaError).not.toContain("<root>: must be object");
    if ("oneOf" in schema) {
      expect(encodedSchemaError).toContain("must match exactly one schema in oneOf");
    }
  });

  it("keeps a oneOf overlap aggregate when the string decodes to a scalar", async () => {
    const { submit } = makeTool({
      schema: {
        oneOf: [
          { type: "string", minLength: 4 },
          { type: "string", maxLength: 10 },
        ],
      },
    });
    const expected = "<root>: must match exactly one schema in oneOf";
    await expect(submit("123456")).rejects.toThrow(expected);
    const retry = await submit("123456");
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: expected });
  });

  it("keeps a nested oneOf overlap diagnostic", async () => {
    const { submit } = makeTool({
      schema: {
        oneOf: [
          {
            oneOf: [
              { type: "string", minLength: 4 },
              { type: "string", maxLength: 10 },
            ],
          },
          { type: "null" },
        ],
      },
    });
    const expected = "<root>: must match exactly one schema in oneOf";
    const firstError = await submit("123456").catch((error: unknown) => error);
    expect(String(firstError)).toContain(expected);
    expect(String(firstError)).not.toContain("must be string");
    const retry = await submit("123456");
    expectRejected(retry);
    const schemaError = (retry.details as { schemaError: string }).schemaError;
    expect(schemaError).toContain(expected);
    expect(schemaError).not.toContain("must be string");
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

  it("keeps a genuine oneOf overlap visible alongside a decoded field error", async () => {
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
    expect(schemaError).toContain("a: must be number");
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

  it("keeps the root type error for a malformed string result", async () => {
    const schema = {
      type: "object",
      properties: { summary: { type: "string", maxLength: 10 } },
      required: ["summary"],
    };
    const { submit } = makeTool({ schema });
    await expect(submit("not JSON")).rejects.toThrow("<root>: must be object");
    const retry = await submit("not JSON");
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: "<root>: must be object" });
  });

  it("keeps a string constraint error when a JSON scalar decodes to another type", async () => {
    const { submit } = makeTool({ schema: { type: "string", minLength: 4 } });
    const expected = "<root>: must not have fewer than 4 characters";
    await expect(submit("12")).rejects.toThrow(expected);
    const retry = await submit("12");
    expectRejected(retry);
    expect(retry.details).toMatchObject({ schemaError: expected });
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

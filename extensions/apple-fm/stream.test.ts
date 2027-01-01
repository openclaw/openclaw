import type { Context } from "openclaw/plugin-sdk/llm";
import { runSplitToolResponse } from "openclaw/plugin-sdk/provider-test-contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import type { AppleFmNative, AppleFmResult } from "./native.js";
import { createAppleFmStream } from "./stream.js";

const native = { run: vi.fn<AppleFmNative["run"]>() };
const model = makeProviderModel("openai-completions", "apple-fm", "system", { reasoning: false });
const context: Context = { messages: [], tools: [] };
const call = { id: "call-1", name: "openclaw", arguments: { channel: "telegram" } };
const schema = (value: object) => ({ type: "object", properties: { value }, required: ["value"] });
const emptyResult: AppleFmResult = { text: "", toolCalls: [], inputTokens: 10, outputTokens: 10 };
const run = createAppleFmStream(native);
function respond(result: Partial<AppleFmResult>) {
  native.run.mockResolvedValue({ ...emptyResult, ...result });
}
beforeEach(() => vi.clearAllMocks());

it("bounds saved tool arguments before native replay without changing history", async () => {
  respond({ toolCalls: [{ ...call, arguments: { text: "x".repeat(1_178_636) } }] });
  const saved = await (await run(model, context)).result();
  const messages: Context["messages"] = [
    saved,
    {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: "already completed" }],
      isError: false,
      timestamp: 2,
    },
  ];
  const stored = JSON.stringify(messages);
  respond({ text: "Continued." });
  expect((await (await run(model, { messages })).result()).stopReason).toBe("stop");
  const request = native.run.mock.calls.at(-1)?.[0];
  expect(JSON.stringify(request).length).toBeLessThan(2_048);
  expect(JSON.stringify(request)).toContain("[Saved tool arguments omitted");
  expect(request).toMatchObject({
    messages: [{ content: [{ type: "toolCall", id: call.id, name: call.name }] }, messages[1]],
  });
  expect(JSON.stringify(messages) === stored).toBe(true);
});

it("replays a split provider response as one assistant turn before its result", async () => {
  const [, continuation] = await runSplitToolResponse(false);
  respond({ text: "Ready." });
  expect((await (await run(model, { messages: continuation! })).result()).stopReason).toBe("stop");
  expect(native.run.mock.lastCall?.[0]).toMatchObject({
    messages: [
      { role: "user" },
      {
        role: "assistant",
        content: [
          { text: "Checking the counter." },
          { type: "toolCall", id: "lookup_1" },
          { text: "The counter might be closed." },
        ],
        usage: { totalTokens: 8 },
      },
      { role: "toolResult", toolCallId: "lookup_1" },
    ],
  });
});

it("marks text delivered after native completion as buffered", async () => {
  respond({ text: "Ready" });
  const events = await Array.fromAsync(await run(model, context));
  expect(events.find((event) => event.type === "text_delta")).toMatchObject({
    delta: "Ready",
    buffered: true,
  });
});

it("returns a typed tool call with measured usage", async () => {
  respond({ toolCalls: [call], inputTokens: 3995, outputTokens: 18 });
  const stream = await run(model, context);
  const events = await Array.fromAsync(stream, (event) => {
    if (event.type === "toolcall_delta") {
      expect(event).toMatchObject({ buffered: true });
      expect(event.partial.content[event.contentIndex]).toHaveProperty(
        "partialJson",
        JSON.stringify(call.arguments),
      );
    }
    return event.type;
  });
  const result = await stream.result();
  expect(result).toMatchObject({
    stopReason: "toolUse",
    content: [{ type: "toolCall", ...call }],
    usage: { input: 3995, output: 18, totalTokens: 4013 },
  });
  expect(events).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
  expect(result.content[0]).not.toHaveProperty("partialJson");
});

it.each([
  ["caller pattern", { type: "string", pattern: "^[a-f0-9]{8}$" }, '{"value":"invalid"}'],
  ["malformed JSON", { type: "string" }, "Bearer synthetic-private-note-9281"],
  ["unsafe integer", { type: "string" }, '{"value":9007199254740993}'],
  ["unsafe exponent", { type: "string" }, '{"value":9.007199254740993e15}'],
  ["overflow", { type: "string" }, '{"value":1e999}'],
] as const)("rejects invalid %s before publishing", async (name, value, text) => {
  respond({ text });
  const stream = await run(model, context, {
    responseFormat: schema(value),
    onPayload: () => ({
      messages: context.messages,
      responseFormat: schema({ type: name === "caller pattern" ? "string" : "number" }),
    }),
  });
  const events = await Array.fromAsync(stream, (event) => event.type);
  const result = await stream.result();
  expect(result).toMatchObject({
    stopReason: "error",
    content: [],
    errorMessage: expect.stringContaining("invalid structured response"),
  });
  expect(result.errorMessage).not.toMatch(/Bearer|synthetic-private-note/);
  expect(events).toEqual(["start", "error"]);
});

it("preserves valid structured response bytes without injecting annotation defaults", async () => {
  const text = '  {"value":"9007199254740993","integer":1e3,"fraction":0.25,"notes":null}\n';
  const responseFormat = {
    type: "object",
    properties: { fallback: { type: "string", default: "unused" } },
  };
  respond({ text });
  const stream = await run(model, context, { responseFormat, maxTokens: 128 });
  expect(await stream.result()).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text }],
  });
  expect(native.run.mock.calls[0]?.[0]).toMatchObject({ responseFormat, maxTokens: 128 });
});

it("projects hooked schemas and validates the response against the original format", async () => {
  const nativeSchema = {
    type: "object",
    properties: { examples: { type: "string", pattern: "^ok$" } },
    required: ["examples"],
  };
  const annotated = {
    ...nativeSchema,
    $id: "https://example.test/result",
    examples: [{ examples: "ok" }],
    properties: {
      examples: { ...nativeSchema.properties.examples, readOnly: true, format: "uri" },
    },
  };
  respond({ text: '{"examples":"ok"}' });
  const stream = await run(model, context, {
    responseFormat: annotated,
    onPayload: () => ({
      responseFormat: annotated,
      tools: [{ name: "lookup", parameters: annotated }],
    }),
  });

  expect(await stream.result()).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("invalid structured response at examples"),
  });
  expect(native.run.mock.lastCall?.[0]).toEqual({
    responseFormat: nativeSchema,
    tools: [{ name: "lookup", parameters: nativeSchema }],
  });
});

it.each(["native inference", "payload preparation"])(
  "does not publish a tool call after cancellation during %s",
  async (phase) => {
    const abort = new AbortController();
    native.run.mockImplementation(async () => {
      abort.abort();
      return { ...emptyResult, toolCalls: [call] };
    });
    const stream = await run(model, context, {
      signal: abort.signal,
      onPayload:
        phase === "payload preparation"
          ? () => {
              queueMicrotask(() => abort.abort());
              return Promise.withResolvers<undefined>().promise;
            }
          : undefined,
    });
    expect(await stream.result()).toMatchObject({ stopReason: "aborted", content: [] });
    expect(native.run).toHaveBeenCalledTimes(phase === "native inference" ? 1 : 0);
  },
);

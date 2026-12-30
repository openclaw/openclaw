import type { Model } from "@openclaw/llm-core";
import OpenAI from "openai";
import { Stream } from "openai/core/streaming";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { mapCodexEvents } from "../providers/openai-chatgpt-responses-events.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { cleanupSessionResources } from "../session-resources.js";
import {
  OpenAIResponsesWebSocketPostDispatchError,
  parseOpenAIResponsesWebSocketServerError,
} from "./openai-responses-contracts.js";
import {
  createResponsesStreamWithRecovery,
  isInvalidEncryptedContentError,
} from "./openai-responses-replay-internal.js";
import { createOpenAIResponsesAssistantOutput } from "./openai-responses-replay-messages-internal.js";
import { isResponsesServiceTierRejection } from "./openai-responses-service-tier.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import { completedResponse } from "./openai-stream-cases.test-support.js";

const model: Model<"openai-responses"> = makeProviderModel(
  "openai-responses",
  "openai",
  "fixture",
  {
    name: "Fixture",
    baseUrl: "https://api.openai.com/v1",
    reasoning: false,
    contextWindow: 8192,
    maxTokens: 256,
  },
);

afterEach(() => {
  cleanupSessionResources();
  vi.restoreAllMocks();
});

async function openFixtureStream(chunks: readonly Uint8Array[], failure?: Error, sdk = false) {
  let offset = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[offset++];
        if (chunk) {
          controller.enqueue(chunk);
        } else if (failure) {
          controller.error(failure);
        } else {
          controller.close();
        }
      },
    },
    { highWaterMark: 0 },
  );
  const client = new OpenAI({
    apiKey: "fixture-key",
    logLevel: "off",
    fetch: async () =>
      new Response(body, {
        headers: { "content-type": "text/event-stream", "x-request-id": "fixture-request" },
      }),
  });
  const request = {
    model: "fixture",
    stream: true,
    input: [{ role: "user", content: "fixture" }],
  } satisfies Parameters<typeof createResponsesStreamWithRecovery>[0]["request"];
  if (sdk) {
    const response = await client.responses.create({ ...request, stream: true }).asResponse();
    return { stream: Stream.fromSSEResponse(response, new AbortController(), client) };
  }
  return createResponsesStreamWithRecovery({
    client,
    model,
    request,
    requestOptions: undefined,
    buildFullHistoryRequest: () => request,
  });
}

describe("Responses SSE decoding", () => {
  it.each(["mapped", "socket server", "socket close", "sdk connection", "sdk abort"])(
    "retains the provider versus transport distinction for %s",
    async (kind) => {
      const rejection = { type: "error", code: "server_error", message: "provider rejected" };
      const failure =
        kind === "socket server" || kind === "socket close"
          ? new OpenAIResponsesWebSocketPostDispatchError(
              kind === "socket server"
                ? parseOpenAIResponsesWebSocketServerError(rejection)
                : new Error("closed"),
            )
          : kind === "sdk connection"
            ? new OpenAI.APIConnectionError({})
            : new OpenAI.APIUserAbortError();
      async function* events() {
        yield {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            id: "t",
            call_id: "c",
            name: "read",
            arguments: "{}",
            status: "completed",
          },
        };
        if (kind === "mapped") {
          yield rejection;
          return;
        }
        throw failure;
      }
      const requestObservation: { requireToolAdmission?: boolean } = {};
      const output = createOpenAIResponsesAssistantOutput(model);
      const result = processResponsesStream(
        kind === "mapped" ? mapCodexEvents(events()) : events(),
        output,
        { push() {} },
        model,
        { requestObservation },
      );
      if (kind === "mapped") {
        await expect(result).rejects.toThrow("provider rejected");
      } else {
        await expect(result).rejects.toBe(failure);
      }
      expect(output.content).toMatchObject([{ type: "toolCall", name: "read" }]);
      expect(requestObservation.requireToolAdmission).toBe(
        kind === "mapped" || kind === "socket server" ? true : undefined,
      );
    },
  );

  it.each(["named", "envelope", "connection loss", "eof"])(
    "distinguishes an explicit tool rejection from interruption: %s",
    async (ending) => {
      const tool = {
        type: "function_call",
        name: "read",
        arguments: "{}",
        id: "t",
        call_id: "call",
        status: "completed",
      };
      const frames = [
        "data: " +
          JSON.stringify({ type: "response.output_item.done", output_index: 0, item: tool }),
        ...(ending === "named"
          ? ['event: error\ndata: {"message":"access rejected"}']
          : ending === "envelope"
            ? ['data: {"error":{"message":"access rejected"}}']
            : []),
      ];
      const { stream } = await openFixtureStream(
        frames.map((frame) => new TextEncoder().encode(frame + "\n\n")),
        ending === "connection loss" ? new Error("socket lost") : undefined,
      );
      const observed: string[] = [];
      const requestObservation: { requireToolAdmission?: boolean } = {};
      const read = processResponsesStream(
        stream,
        createOpenAIResponsesAssistantOutput(model),
        {
          push(event) {
            observed.push(event.type);
          },
        },
        model,
        { requestObservation },
      );
      if (ending === "named" || ending === "envelope") {
        await expect(read).rejects.toBeInstanceOf(OpenAI.APIError);
        await expect(read).rejects.toThrow("access rejected");
      } else {
        await expect(read).rejects.toThrow(
          ending === "eof" ? "before a terminal response event" : "socket lost",
        );
      }
      expect(observed).toContain("toolcall_end");
      expect(requestObservation.requireToolAdmission).toBe(
        ending === "named" || ending === "envelope" ? true : undefined,
      );
    },
  );

  it("coalesces adjacent text for the same item and part within each body read", async () => {
    const text = (delta: string, fields: Record<string, unknown> = {}) => ({
      type: "response.output_text.delta",
      item_id: "msg_a",
      output_index: 0,
      content_index: 0,
      delta,
      ...fields,
    });
    const annotation = { type: "response.output_text.annotation.added", content_index: 0 };
    const reasoning = { type: "response.reasoning_text.delta", delta: "thought" };
    const tool = { type: "response.function_call_arguments.delta", delta: "{}" };
    const otherPart = text("d", { content_index: 1 });
    const otherItem = text("e", { item_id: "msg_b" });
    const otherOutput = text("f", { output_index: 1 });
    const attested = text("g", { headers: { "openai-model": "fixture-model" } });
    const encode = (...events: object[]) =>
      new TextEncoder().encode(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      );
    const { stream } = await openFixtureStream([
      encode(
        text("a"),
        text("b"),
        annotation,
        text("c"),
        otherPart,
        otherItem,
        otherOutput,
        attested,
        text("g"),
        reasoning,
        text("h"),
        tool,
        text("i"),
      ),
      encode(text("j"), text("k")),
    ]);
    const events: unknown[] = [];
    for await (const event of stream) {
      events.push(event);
    }
    expect(events).toEqual([
      text("ab"),
      annotation,
      text("c"),
      otherPart,
      otherItem,
      otherOutput,
      attested,
      text("g"),
      reasoning,
      text("h"),
      tool,
      text("i"),
      text("jk"),
    ]);
  });

  it("delivers buffered text before a malformed record from the same read", async () => {
    const wire = new TextEncoder().encode(
      'data: {"type":"response.output_text.delta","item_id":"msg","output_index":0,"content_index":0,"delta":"a"}\n\n' +
        'data: {"type":"response.output_text.delta","item_id":"msg","output_index":0,"content_index":0,"delta":"b"}\n\n' +
        "data: {malformed}\n\n",
    );
    const { stream } = await openFixtureStream([wire]);
    const events = stream[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { delta: "ab" }, done: false });
    await expect(events.next()).rejects.toThrow("malformed server-sent event JSON");
  });

  it.each([
    {
      name: "multiline JSON, mixed line endings, split UTF-8, and final EOF",
      wire:
        ': heartbeat\r\nevent: response.output_text.delta\rdata: {"type":\r\n' +
        'data: "response.output_text.delta",\ndata: "delta":"🌊"}\r\n\r\n' +
        'data: {"delta":"final"}',
      expected: [{ type: "response.output_text.delta", delta: "🌊" }, { delta: "final" }],
    },
    {
      name: "exact field names and EOF after a trailing ignored line",
      wire:
        "database: ignored\neventual: error\nevent: error\nevent\n" +
        'data: {"delta":"kept"}\nid: trailing\r\n',
      expected: [{ delta: "kept" }],
    },
    {
      name: "thread event envelopes including embedded error payloads",
      wire: 'event: thread.message.delta\ndata: {"error":{"message":"thread data"}}\n\n',
      expected: [{ event: "thread.message.delta", data: { error: { message: "thread data" } } }],
    },
    {
      name: "BOM at stream and later line starts",
      wire: '\uFEFFdata: {"delta":"first"}\n\n\uFEFFdata: {"delta":"second"}\n\n',
      expected: [{ delta: "first" }, { delta: "second" }],
    },
    {
      name: "BOM-only lines dispatch the preceding event",
      wire: 'data: {"delta":"first"}\n\uFEFF\ndata: {"delta":"second"}\n\n',
      expected: [{ delta: "first" }, { delta: "second" }],
    },
    {
      name: "only one initial BOM is removed",
      wire: '\uFEFF\uFEFFdata: {"delta":"ignored"}\n\ndata: {"delta":"kept"}\n\n',
      expected: [{ delta: "kept" }],
    },
    {
      name: "ignored fields and exact DONE stopping before malformed trailing data",
      wire:
        ": heartbeat\nid: fixture\nretry: 100\nevent:\n\n" +
        'event: custom\ndata: {"delta":"kept"}\n\ndata: [DONE]\n\ndata: PRIVATE-MALFORMED\n\n',
      expected: [{ delta: "kept" }],
    },
  ])("preserves $name", async ({ wire, expected }) => {
    const chunks = Array.from(new TextEncoder().encode(wire), (byte) => Uint8Array.of(byte));
    const { stream } = await openFixtureStream(chunks);
    const events = [];
    for await (const event of stream) {
      events.push(event);
    }
    expect(events).toEqual(expected);
  });

  it.each([
    "data: PRIVATE-MALFORMED\n\n",
    "data: PRIVATE-MALFORMED",
    "event: response.output_text.delta\n\n",
    "data\n\n",
    "data:\n\n",
    "data: [DONE] \n\n",
  ])("sanitizes invalid SSE JSON (%j)", async (wire) => {
    const { stream } = await openFixtureStream([new TextEncoder().encode(wire)]);
    const read = async () => {
      for await (const event of stream) {
        throw new Error(`invalid fixture emitted ${JSON.stringify(event)}`);
      }
    };
    await expect(read()).rejects.toThrow(
      new SyntaxError("Error reading response: malformed server-sent event JSON."),
    );
  });

  it.each([
    {
      wire: 'event: error\ndata: {"message":"fixture failure","code":"fixture_code"}\n\n',
      payload: { message: "fixture failure", code: "fixture_code" },
      message: "fixture failure",
    },
    {
      wire: 'data: {"error":{"message":"fixture failure","code":"fixture_code"}}\n\n',
      payload: { message: "fixture failure", code: "fixture_code" },
      message: "fixture failure",
    },
    { wire: "event: error\ndata: null\n\n", payload: null, message: "(no status code or body)" },
    { wire: "event: error\ndata: 42\n\n", payload: 42, message: "42" },
    { wire: 'event: error\ndata: "failure"\n\n', payload: "failure", message: '"failure"' },
  ])("preserves SDK API errors ($wire)", async ({ wire, payload, message }) => {
    const { stream } = await openFixtureStream([new TextEncoder().encode(wire)]);
    const read = async () => {
      for await (const event of stream) {
        throw new Error(`error fixture emitted ${JSON.stringify(event)}`);
      }
    };
    const result = read();
    await expect(result).rejects.toBeInstanceOf(OpenAI.APIError);
    await expect(result).rejects.toMatchObject({ message, error: payload });
  });

  it.each([
    'event: error\ndata: {"type":"error","code":"unsupported_parameter","param":"service_tier","message":"fixture rejection"}\n\n',
    'data: {"type":"error","code":"unsupported_parameter","param":"service_tier","message":"fixture rejection"}\n\n',
    'data: {"error":{"code":"invalid_encrypted_content","message":"fixture rejection","param":"input","type":"invalid_request_error"}}\n\n',
    'event: thread.message.delta\ndata: {"error":{"message":"thread payload"}}\n\n',
    "data: [DONE] trailing\n\n",
    "data: {malformed fixture}\n\n",
  ])("matches the pinned SDK's events and transport error classification (%j)", async (wire) => {
    const run = async (sdk: boolean) => {
      const { stream } = await openFixtureStream([new TextEncoder().encode(wire)], undefined, sdk);
      const events: unknown[] = [];
      async function* captureEvents() {
        for await (const event of stream) {
          events.push(event);
          yield event;
        }
      }
      try {
        await processResponsesStream(
          captureEvents(),
          createOpenAIResponsesAssistantOutput(model),
          { push() {} },
          model,
        );
        return { events };
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        return {
          events,
          error,
          serviceTierRejection: isResponsesServiceTierRejection(error),
          encryptedContentRejection: isInvalidEncryptedContentError(error),
        };
      }
    };
    const expected = await run(true);
    const actual = await run(false);
    expect(actual.events).toEqual(expected.events);
    expect(actual.serviceTierRejection).toBe(expected.serviceTierRejection);
    expect(actual.encryptedContentRejection).toBe(expected.encryptedContentRejection);
    if (!expected.error) {
      throw new Error("SDK fixture must reach the transport error boundary");
    }
    expect(actual.error).toBeInstanceOf(expected.error.constructor);
    expect(actual.error).toMatchObject({
      message: expected.error.message,
      name: expected.error.name,
    });
    for (const field of Object.keys(expected.error)) {
      expect(actual.error).toHaveProperty(field, Reflect.get(expected.error, field));
    }
    if (expected.error instanceof OpenAI.APIError && actual.error instanceof OpenAI.APIError) {
      expect(Array.from(actual.error.headers ?? [])).toEqual(
        Array.from(expected.error.headers ?? []),
      );
    }
  });

  it.each([
    {
      name: "transport AbortError",
      failure: new DOMException("fixture abort", "AbortError"),
      aborted: true,
    },
    {
      name: "Expo transport abort",
      failure: new Error("FetchRequestCanceledException: fixture"),
      aborted: true,
    },
    { name: "read failure", failure: new Error("fixture read failure"), aborted: false },
    {
      name: "provider APIError named AbortError",
      failure: Object.assign(
        new OpenAI.APIError(undefined, { message: "fixture API failure" }, undefined, undefined),
        { name: "AbortError" },
      ),
      aborted: false,
    },
  ])("preserves $name after an emitted event", async ({ failure, aborted }) => {
    const { stream } = await openFixtureStream(
      [new TextEncoder().encode('data: {"delta":"before"}\n\n')],
      failure,
    );
    const iterator = stream[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({ value: { delta: "before" }, done: false });
    if (aborted) {
      await expect(iterator.next()).resolves.toMatchObject({ done: true });
    } else {
      await expect(iterator.next()).rejects.toBe(failure);
    }
  });
});

describe("Responses terminal body disposal", () => {
  it.each(["byte bound", "deadline", "shutdown", "caller cancellation"] as const)(
    "returns terminal immediately and cancels trailing bytes on %s",
    async (end) => {
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const cancelled = createDeferred();
      const caller = new AbortController();
      let source: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify(completedResponse("fixture", []))}\n\n`,
            ),
          );
        },
        cancel: () => cancelled.resolve(),
      });
      const client = new OpenAI({
        apiKey: "fixture-key",
        fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      });
      const request = {
        model: "fixture",
        stream: true,
        input: [{ role: "user", content: "fixture" }],
      } satisfies Parameters<typeof createResponsesStreamWithRecovery>[0]["request"];
      const { stream } = await createResponsesStreamWithRecovery({
        client,
        model,
        request,
        buildFullHistoryRequest: () => request,
        requestOptions: { signal: caller.signal },
      });
      const output = createOpenAIResponsesAssistantOutput(model);
      await processResponsesStream(stream, output, { push() {} }, model);
      expect(output.stopReason).toBe("stop");
      expect(timeout).toHaveBeenCalledWith(250);
      if (end === "byte bound") {
        if (!source) {
          throw new Error("missing fixture source");
        }
        source.enqueue(new Uint8Array(64 * 1024));
      } else if (end === "deadline") {
        deadline.abort();
      } else if (end === "shutdown") {
        cleanupSessionResources();
      } else {
        caller.abort();
      }
      await cancelled.promise;
    },
  );
});

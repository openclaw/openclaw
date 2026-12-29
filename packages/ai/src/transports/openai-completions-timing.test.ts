import { setTimeout as delay } from "node:timers/promises";
import { getAssistantEventTimes } from "@openclaw/llm-core/event-stream";
import { expect, it, vi } from "vitest";
import {
  providerRequestObservation,
  type ProviderRequestObservation,
  type OpenAICompletionsOptions,
} from "../provider-options.js";
import { streamSimpleOpenAICompletions } from "../providers/openai-completions.js";
import {
  collectStream,
  replyContext,
  startSse,
  streamFixture,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import {
  createDeepSeekCompletionsModel,
  makeCompletionsChunk,
  makeCompletionsModel,
  makeCompletionsToolDelta,
} from "./openai-completions.test-support.js";

it("omits direct tool timing for an address-only Completions request", async () => {
  await withServer(
    (_request, response) => {
      startSse(response);
      writeSse(
        response,
        makeCompletionsChunk(makeCompletionsToolDelta("call_1", "read", "{}"), "tool_calls"),
      );
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const onEndpoint = vi.fn();
      const { events, result } = await collectStream(
        streamSimpleOpenAICompletions(
          makeCompletionsModel({ baseUrl }),
          replyContext(),
          providerRequestObservation.attach(
            { apiKey: "synthetic" },
            { observeOutputTiming: false, onEndpoint },
          ),
        ),
      );
      expect(onEndpoint).toHaveBeenCalledOnce();
      expect(result.content).toMatchObject([{ type: "toolCall", name: "read", arguments: {} }]);
      const deltas = events.filter((event) => event.type === "toolcall_delta");
      expect(deltas.map((event) => event.delta)).toEqual(["{}"]);
      expect(deltas.map((event) => getAssistantEventTimes(event))).toEqual([undefined]);
    },
  );
});

it("marks a complete message inside an SSE frame as buffered", async () => {
  await withServer(
    (_request, response) => {
      startSse(response);
      writeSse(response, {
        id: "sample",
        choices: [
          { index: 0, message: { role: "assistant", content: "reply" }, finish_reason: "stop" },
        ],
      });
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const { events, result } = await collectStream(
        createOpenAICompletionsTransportStreamFn()(
          makeCompletionsModel({ baseUrl }),
          replyContext(),
          { apiKey: "synthetic" },
        ),
      );
      expect(result.stopReason).toBe("stop");
      expect(events.find((event) => event.type === "text_delta")).toMatchObject({
        delta: "reply",
        buffered: true,
      });
    },
  );
});

it.each([
  ["text_delta", { content: "later" }],
  ["thinking_delta", { reasoning_content: "later" }],
] as const)("marks %s replayed after a tool call as buffered", async (type, part) => {
  const { run, events } = streamFixture(makeCompletionsModel({ reasoning: true }));
  await run([
    makeCompletionsChunk(makeCompletionsToolDelta("call_a", "lookup", "")),
    makeCompletionsChunk(part),
    makeCompletionsChunk({}, "tool_calls"),
  ]);
  expect(events.find((event) => event.type === type)).toMatchObject({
    delta: "later",
    buffered: true,
  });
});

it("distinguishes live text from arguments held until legacy tool confirmation", async () => {
  const { run, events } = streamFixture();
  await run([
    makeCompletionsChunk({ content: "live" }),
    makeCompletionsChunk({ function_call: { name: "lookup", arguments: "{}" } }),
    makeCompletionsChunk({}, "function_call"),
  ]);
  const first = events.find((event) => event.type === "text_delta");
  expect(first?.delta).toBe("live");
  expect(first).not.toHaveProperty("buffered");
  expect(events.find((event) => event.type === "toolcall_delta")).toMatchObject({
    delta: "{}",
    buffered: true,
  });
});

it.each([
  ["toolcall_delta", makeCompletionsToolDelta("call_b", "lookup", "{}"), "tool_calls"],
  ["thinking_delta", { reasoning_content: "live" }, "stop"],
] as const)(
  "marks held text, but not the incoming %s, at a stream transition",
  async (type, next, reason) => {
    const { run, events } = streamFixture(makeCompletionsModel({ reasoning: true }));
    await run([
      makeCompletionsChunk({ content: "<thi" }),
      makeCompletionsChunk(next),
      makeCompletionsChunk({}, reason),
    ]);
    const deltas = events.filter((event) => "delta" in event);
    expect(deltas).toMatchObject([{ type: "text_delta", delta: "<thi", buffered: true }, { type }]);
    expect(deltas[1]).not.toHaveProperty("buffered");
  },
);

it.each([
  ["<thi", "s>", makeCompletionsModel()],
  ["<", "this>", makeCompletionsModel()],
  ["<|DS", "MLsentence>", createDeepSeekCompletionsModel()],
  ["<|tool_", "box>", makeCompletionsModel({ id: "gemma-4" })],
  ["<|tool_", "box>\n<|tool_", makeCompletionsModel({ id: "gemma-4" })],
] as const)("marks a literal prefix held across %s and %s", async (first, second, model) => {
  const { text, events } = streamFixture(model);
  await text([first, second, " next"]);
  const deltas = events.filter((event) => event.type === "text_delta");
  expect(deltas[0]).toMatchObject({ delta: first + second, buffered: true });
  expect(deltas.at(-1)).toMatchObject({ delta: " next" });
  expect(deltas.at(-1)).not.toHaveProperty("buffered");
});

it.each([
  { model: makeCompletionsModel(), syntax: "<think>hidden</think>" },
  { model: makeCompletionsModel({ id: "gemma-4" }), syntax: "<think>hidden</think>" },
  {
    model: createDeepSeekCompletionsModel(),
    syntax: "<|DSML|tool_use_error>body</|DSML|tool_use_error>",
  },
])("keeps new answers live across split $model.id markup", async ({ model, syntax }) => {
  for (let split = 1; split < syntax.length; split++) {
    const { text, events } = streamFixture(model);
    await text([syntax.slice(0, split), syntax.slice(split) + " Answer"]);
    const answer = events.find((event) => event.type === "text_delta");
    expect(answer?.delta, String(split)).toBe(" Answer");
    expect(answer, String(split)).not.toHaveProperty("buffered");
  }
});

it("marks text released only by the final parser flush as buffered", async () => {
  const { text, events } = streamFixture();
  await text(["<thi"]);
  expect(events.find((event) => event.type === "text_delta")).toMatchObject({
    delta: "<thi",
    buffered: true,
  });
});

it.each([undefined, "application/vnd.api+json", "application/json"])(
  "marks JSON decoding as buffered regardless of its content type (%s)",
  async (contentType) => {
    let sendBody: (() => void) | undefined;
    await withServer(
      (_request, response) => {
        response.writeHead(200, contentType ? { "content-type": contentType } : {});
        sendBody = () =>
          response.end(
            JSON.stringify({
              id: "sample",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "reply" },
                  finish_reason: "stop",
                },
              ],
            }),
          );
        response.flushHeaders();
      },
      async (baseUrl) => {
        const options = {
          apiKey: "synthetic",
          streaming: false,
        } satisfies OpenAICompletionsOptions;
        for (const createStream of [
          createOpenAICompletionsTransportStreamFn(),
          streamSimpleOpenAICompletions,
        ]) {
          const observation: ProviderRequestObservation = {};
          const stream = await createStream(
            makeCompletionsModel({ baseUrl }),
            replyContext(),
            providerRequestObservation.attach({ ...options }, observation),
          );
          const start = await stream[Symbol.asyncIterator]().next();
          try {
            expect(start.value).toMatchObject({ type: "start" });
            expect(observation.snapshot).toBeUndefined();
            if (!start.done && start.value.type === "start") {
              expect(
                start.value.partial.diagnostics?.some(
                  (entry) => entry.type === "provider_response_buffered",
                ),
              ).not.toBe(true);
            }
          } finally {
            sendBody?.();
          }
          const { result } = await collectStream(stream);
          expect(result.stopReason).toBe("stop");
          expect(observation.snapshot).toEqual({ kind: "buffered", timestamp: expect.any(Number) });
          expect(result.diagnostics?.map((entry) => entry.type) ?? []).not.toContain(
            "provider_response_buffered",
          );
        }
      },
    );
  },
);

it("stops marking replayed chunks when the context buffer gives way to live output", async () => {
  const { run, events } = streamFixture();
  await run(
    [
      makeCompletionsChunk({ role: "assistant" }),
      makeCompletionsChunk({ content: "held" }),
      makeCompletionsChunk({ content: "live" }, "stop"),
    ],
    { bufferedChunkCount: 2 },
  );
  const deltas = events.filter((event) => event.type === "text_delta");
  expect(deltas).toMatchObject([{ delta: "held", buffered: true }, { delta: "live" }]);
  expect(deltas[1]).not.toHaveProperty("buffered");
});

it("marks the first output in the context budget overflow chunk but not the next read", async () => {
  await withServer(
    (_request, response) => {
      startSse(response);
      response.write('data: {"choices":[]}\n\n'.repeat(8192));
      writeSse(response, makeCompletionsChunk({ content: "held" }));
      writeSse(
        response,
        makeCompletionsChunk(makeCompletionsToolDelta("call_1", "read", "{}"), "tool_calls"),
      );
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const { events, result } = await collectStream(
        createOpenAICompletionsTransportStreamFn()(
          makeCompletionsModel({
            baseUrl,
            provider: "local",
            contextWindow: 10000,
            maxTokens: 9000,
          }),
          replyContext("x".repeat(4000)),
          { apiKey: "synthetic" },
        ),
      );
      expect(result.stopReason).toBe("toolUse");
      const deltas = events.filter((event) => "delta" in event);
      expect(deltas).toMatchObject([
        { type: "text_delta", delta: "held", buffered: true },
        { type: "toolcall_delta", delta: "{}" },
      ]);
      expect(deltas[1]).not.toHaveProperty("buffered");
    },
  );
});

it("marks successful delayed context-budget replay as buffered", async () => {
  let finished = false;
  let release: Promise<void> | undefined;
  await withServer(
    (_request, response, body) => {
      expect(JSON.parse(body).max_completion_tokens).toBeLessThan(9000);
      startSse(response);
      writeSse(response, makeCompletionsChunk({ content: "first" }));
      release = delay(20).then(() => {
        finished = true;
        writeSse(response, makeCompletionsChunk({ content: "last" }, "stop"));
        response.end("data: [DONE]\n\n");
      });
    },
    async (baseUrl) => {
      const observation: ProviderRequestObservation = {};
      const source = await createOpenAICompletionsTransportStreamFn()(
        makeCompletionsModel({ baseUrl, provider: "local", contextWindow: 10000, maxTokens: 9000 }),
        replyContext("x".repeat(4000)),
        providerRequestObservation.attach({ apiKey: "synthetic" }, observation),
      );
      let firstDelta;
      for await (const event of source) {
        if (event.type === "text_delta") {
          expect(finished).toBe(true);
          firstDelta ??= event;
        }
      }
      expect(firstDelta).toMatchObject({ buffered: true });
      const result = await source.result();
      expect(result.stopReason).toBe("stop");
      expect(observation.snapshot).toEqual({ kind: "buffered", timestamp: expect.any(Number) });
      expect(result.diagnostics?.map((entry) => entry.type) ?? []).not.toContain(
        "provider_response_buffered",
      );
      await release;
    },
  );
});

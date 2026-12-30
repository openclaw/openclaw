import { GenerateContentResponse } from "@google/genai";
import {
  createAssistantMessageEventStream,
  getAssistantEventTimes,
} from "@openclaw/llm-core/event-stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bedrockModel,
  mockStream,
  startEvent,
  stopEvent,
  streamBedrockForTest,
  textDelta,
} from "../extensions/amazon-bedrock/test-api.js";
import { createAppleFmStream } from "../extensions/apple-fm/test-api.js";
import {
  collectTestMetrics,
  installTestMeter,
  installRealOtelSdkTestHarness,
  startOtelService,
} from "../extensions/diagnostics-otel/test-api.js";
import { createGoogleGenerativeAiTransportStreamFn } from "../extensions/google/test-api.js";
import { streamModel, wrapLmstudioInferencePreload } from "../extensions/lmstudio/test-api.js";
import { createOllamaStreamFn } from "../extensions/ollama/test-api.js";
import {
  baseUrl as radiusBaseUrl,
  createRadiusStreamFn,
  usage as radiusUsage,
} from "../extensions/radius/test-api.js";
import { createApiRegistry } from "../packages/ai/src/api-registry.js";
import { configureAiTransportHost, getAiTransportHost } from "../packages/ai/src/host.js";
import {
  providerRequestObservation,
  type ProviderRequestObservation,
} from "../packages/ai/src/provider-options.js";
import {
  anthropicModel,
  createAnthropicResponse,
} from "../packages/ai/src/provider-transport-parity.test-support.js";
import {
  completedResponse,
  createJwt,
  sseResponse,
} from "../packages/ai/src/providers/openai-chatgpt-responses.test-helpers.js";
import { makeProviderModel } from "../packages/ai/src/providers/provider-model.test-support.js";
import { registerBuiltInApiProviders } from "../packages/ai/src/providers/register-builtins.js";
import { createAnthropicMessagesTransportStreamFn } from "../packages/ai/src/transports/anthropic-transport-stream.js";
import { createAssistantOutput } from "../packages/ai/src/transports/assistant-output.js";
import { createOpenAICompletionsTransportStreamFn } from "../packages/ai/src/transports/openai-completions-transport.js";
import { createOpenAIResponsesTransportStreamFn } from "../packages/ai/src/transports/openai-responses-client.js";
import { responsesServiceTierObserver } from "../packages/ai/src/transports/openai-responses-contracts.js";
import type { Api, AssistantMessage, Model } from "../packages/ai/src/types.js";
import { onLlmRequestActivity } from "../packages/ai/src/utils/llm-request-activity.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "../src/agents/embedded-agent-runner/run/attempt-tool-call-text-promotion.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../src/agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { wrapStreamFnTextTransforms } from "../src/agents/plugin-text-transforms.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../src/infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../src/infra/diagnostic-trace-context.js";
import { fetchWithSsrFGuard, type GuardedFetchOptions } from "../src/infra/net/fetch-guard.js";

const upstream = vi.hoisted(() => ({
  fetch: vi.fn<typeof fetch>(),
  guardedFetch: vi.fn(),
  google: vi.fn(),
}));

vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal()),
  GoogleGenAI: class {
    models = { generateContentStream: upstream.google };
  },
}));
vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (importOriginal) => ({
  ...(await importOriginal()),
  buildGuardedModelFetch: () => upstream.fetch,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithSsrFGuard: upstream.guardedFetch,
}));

const initialHost = getAiTransportHost();
const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };
const options = { apiKey: "synthetic-context-contract", transport: "sse" as const };
const registry = createApiRegistry();
registerBuiltInApiProviders(registry);

afterEach(() => {
  configureAiTransportHost(initialHost);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function* events(values: unknown[]) {
  yield* values;
}

function respond(response: Response) {
  upstream.fetch.mockResolvedValue(response);
  configureAiTransportHost({ ...initialHost, buildModelFetch: () => upstream.fetch });
  vi.stubGlobal("fetch", upstream.fetch);
}

function registeredProvider(target: Model) {
  const provider = registry.getApiProvider(target.api);
  if (!provider) {
    throw new Error(`Unregistered contract API: ${target.api}`);
  }
  return provider;
}

function builtin(target: Model, apiKey = options.apiKey) {
  const provider = registeredProvider(target);
  return provider.streamSimple(target, context, { ...options, apiKey }).result();
}

function model<A extends Api>(api: A, provider = "openai", id = "gpt-5.5") {
  return makeProviderModel(api, provider, id, {
    reasoning: false,
    baseUrl: "https://api.openai.com/v1",
  });
}

it.each(["anthropic", "anthropic-late-close", "bedrock"] as const)(
  "stops %s generation at the terminal record but drains the response",
  async (provider) => {
    const started = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(started);
    const { signal } = new AbortController();
    const anthropic = provider !== "bedrock";
    const target = anthropic ? { ...anthropicModel, reasoning: false } : bedrockModel();
    const times = anthropic
      ? [20, 40, 100, 110, 160, provider === "anthropic" ? 160 : 810, 810]
      : [20, 100, 160, 810];
    const stopClock = onLlmRequestActivity(signal, () => {
      clock.mockReturnValue(started + (times.shift() ?? 810));
    });
    if (anthropic) {
      respond(
        createAnthropicResponse([
          { type: "message_start", message: { id: "msg_stop", usage: { input_tokens: 3 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reply" } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
          { type: "ping" },
        ]),
      );
    } else {
      mockStream([
        startEvent,
        textDelta("reply"),
        stopEvent,
        { metadata: { usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } } },
      ]);
    }
    const completed: unknown[] = [];
    const enabled = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    const unsubscribe = onTrustedInternalDiagnosticEvent((event) => {
      if (event.type === "model.call.completed" && event.runId === "terminal-record") {
        completed.push(event);
      }
    });
    try {
      const call = wrapStreamFnWithDiagnosticModelCallEvents(
        anthropic
          ? createAnthropicMessagesTransportStreamFn()
          : (_model, ctx, request) =>
              streamBedrockForTest(bedrockModel(), ctx, { ...request, region: "us-east-1" }),
        {
          runId: "terminal-record",
          provider: target.provider,
          model: target.id,
          api: target.api,
          trace: createDiagnosticTraceContext(),
          nextCallId: () => "terminal-call",
        },
      );
      const stream = await call(target, context, { ...options, signal });
      for await (const _ of stream) {
      }
      expect(await stream.result()).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "reply" }],
        usage: { output: 1 },
      });
      await waitForDiagnosticEventsDrained();
      expect(completed).toMatchObject([
        { timeToFirstTokenMs: 100, generationDurationMs: 60, durationMs: 810 },
      ]);
    } finally {
      unsubscribe();
      stopClock();
      setDiagnosticsEnabledForProcess(enabled);
    }
  },
);

describe("model stream timing", () => {
  it("keeps the live Ollama suffix when an unobserved transform removes held text", async () => {
    const target = model("ollama", "ollama", "kimi-k2.6:cloud");
    const answer = "Visible text that crosses the sanitizer window. ".repeat(14);
    const lines = ["Hello ", answer, ""].map((content, index) =>
      JSON.stringify({
        model: target.id,
        message: { role: "assistant", content },
        done: index === 2,
      }),
    );
    upstream.guardedFetch.mockResolvedValue({
      response: new Response(lines.join("\n") + "\n"),
      release: async () => {},
    });
    const invoke = wrapStreamFnTextTransforms({
      streamFn: createOllamaStreamFn("http://127.0.0.1:11434"),
      output: [{ from: "Hello ", to: "" }],
    });
    const stream = await invoke(target, context, {});
    const seen = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        seen.push([event.delta, Boolean(event.buffered)]);
      }
    }
    expect(seen).toEqual([[answer, false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: answer }]);
  });
  const sdk = installRealOtelSdkTestHarness();
  it("preserves byte histograms without producer timing for metrics-only OpenTelemetry", async () => {
    const enabled = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    try {
      const { reader } = installTestMeter();
      await startOtelService({ metrics: true, traces: false });
      const target = model("openai-completions");
      const clock = vi.spyOn(Date, "now").mockReturnValue(100);
      const message = createAssistantOutput(target);
      message.content = [{ type: "text", text: "hello" }];
      const call = wrapStreamFnWithDiagnosticModelCallEvents(
        () => {
          const source = createAssistantMessageEventStream();
          for (const delta of ["he", "llo"]) {
            source.push({ type: "text_delta", contentIndex: 0, delta });
          }
          source.push({ type: "done", reason: "stop", message });
          return source;
        },
        {
          runId: "metrics",
          provider: target.provider,
          model: target.id,
          api: target.api,
          trace: createDiagnosticTraceContext(),
          nextCallId: () => "metrics",
        },
      );
      const stream = await call(target, context);
      clock.mockReturnValue(120);
      const received = [];
      for await (const event of stream) {
        if (event.type === "text_delta") {
          received.push([event.delta, getAssistantEventTimes(event)]);
        }
      }
      expect(await stream.result()).toBe(message);
      await waitForDiagnosticEventsDrained();
      const metrics = await collectTestMetrics(reader, "openclaw.model_call.");
      const value = (field: string) =>
        metrics.find((m) => m.descriptor.name === "openclaw.model_call." + field)?.dataPoints[0]
          ?.value;
      expect(value("time_to_first_byte_ms")).toMatchObject({ sum: 20 });
      expect(value("response_bytes")).toMatchObject({
        sum: 5 + Buffer.byteLength(JSON.stringify({ type: "done", reason: "stop", message })),
      });
      expect(sdk.exporter.getFinishedSpans()).toHaveLength(0);
      expect(received).toEqual([["hello", undefined]]);
    } finally {
      setDiagnosticsEnabledForProcess(enabled);
    }
  });
  it.each(
    ["immediate", "queued"].flatMap((schedule) =>
      [
        "keep",
        "literal",
        "pattern",
        "remove live",
        "unmodified",
        "held literal",
        "held pattern",
        "held capture",
        "held named capture",
        "held contiguous capture",
        "held partial",
        "held replacement",
        "held trimmed",
        "held trimmed keep",
      ].map((rewrite) => ({
        schedule,
        rewrite,
      })),
    ),
  )(
    "times the first retained Ollama append: $schedule / $rewrite",
    async ({ schedule, rewrite }) => {
      const started = 1_800_000_000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(started);
      const target = model("ollama", "ollama", "kimi-k2.6:cloud");
      const prefix = "Hello " + "Visible text that crosses the sanitizer window. ".repeat(14);
      const removed = rewrite === "literal" || rewrite === "pattern" || rewrite === "remove live";
      const trimmed = rewrite.startsWith("held trimmed");
      const capture = rewrite.endsWith("capture");
      const held =
        capture ||
        rewrite === "held literal" ||
        rewrite === "held pattern" ||
        rewrite === "held trimmed";
      const partial = rewrite === "held partial";
      const replace = rewrite === "held replacement";
      const replacements = capture
        ? [
            rewrite === "held contiguous capture"
              ? { from: /^Hello (\S+)(.*)$/u, to: "$1$2" }
              : rewrite === "held capture"
                ? { from: /^Hello (.*)$/u, to: "$1" }
                : { from: /^Hello (?<live>.*)$/u, to: "$<live>" },
          ]
        : trimmed
          ? [{ from: "Answer:", to: "" }, ...(held ? [{ from: /^ {2}/u, to: "" }] : [])]
          : rewrite === "unmodified"
            ? []
            : [
                {
                  from: partial
                    ? "Hell"
                    : rewrite === "held pattern"
                      ? /^Hello /u
                      : held || replace
                        ? "Hello "
                        : rewrite === "pattern"
                          ? /^Hello (?:Visible text that crosses the sanitizer window[.] ){14}/u
                          : removed
                            ? prefix
                            : "absent",
                  to: replace ? "Hi " : "",
                },
                ...(rewrite === "remove live" ? [{ from: "Ready", to: "" }] : []),
              ];
      let input: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          input = controller;
        },
      });
      upstream.guardedFetch.mockResolvedValue({
        response: new Response(body),
        release: async () => {},
      });
      const send = (content: string, done = false) => {
        input.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              model: target.id,
              message: { role: "assistant", content },
              done,
              ...(done ? { done_reason: "stop" } : {}),
            }) + "\n",
          ),
        );
        if (done) {
          input.close();
        }
      };
      const { signal } = new AbortController();
      const releaseAt = rewrite.startsWith("held ") ? 70 : 60;
      const arrivals = [30, releaseAt, 80, 90, 100];
      const stopClock = onLlmRequestActivity(signal, () =>
        clock.mockReturnValue(started + (arrivals.shift() ?? 100)),
      );
      const enabled = areDiagnosticsEnabledForProcess();
      setDiagnosticsEnabledForProcess(true);
      const timings: unknown[] = [];
      const unsubscribe = onTrustedInternalDiagnosticEvent((event) => {
        if (event.type === "model.call.completed" && event.runId === "ollama-append") {
          timings.push([
            event.timeToFirstTokenMs,
            event.timeToFirstTokenUpperBoundMs,
            event.generationDurationMs,
          ]);
        }
      });
      try {
        await startOtelService({ traces: true });
        const native = createOllamaStreamFn("http://127.0.0.1:11434");
        let produced: Promise<unknown> | undefined;
        const call = wrapStreamFnWithDiagnosticModelCallEvents(
          wrapStreamFnTextTransforms({
            streamFn: async (...args) => {
              const raw = await native(...args);
              produced = raw.result();
              return raw;
            },
            output: replacements,
          }),
          {
            runId: "ollama-append",
            provider: target.provider,
            model: target.id,
            api: target.api,
            trace: createDiagnosticTraceContext(),
            nextCallId: () => "append",
          },
        );
        const stream = await call(target, context, { signal });
        const iterator = stream[Symbol.asyncIterator]();
        const delivered: string[] = [];
        const readDelta = async () => {
          for (;;) {
            const next = await iterator.next();
            if (next.done) {
              return false;
            }
            if (next.value.type === "text_delta") {
              delivered.push(next.value.delta);
              return true;
            }
          }
        };
        if (!trimmed) {
          send("Hello ");
        }
        for (const content of trimmed
          ? ["hidden ".repeat(14) + "\uFE0F Answer:  ", held ? "OK " : "OK   ", "Ready", "!"]
          : [prefix.slice(6), "Ready", "!"]) {
          send(content);
          if (schedule === "immediate") {
            expect(await readDelta()).toBe(true);
          }
        }
        send("", true);
        await produced;
        while (await readDelta()) {}
        const expected = trimmed
          ? ["", held ? "OK" : "  OK", held ? " Ready" : "   Ready", "!"]
          : [
              held
                ? prefix.slice(6)
                : partial
                  ? prefix.slice(4)
                  : replace
                    ? "Hi " + prefix.slice(6)
                    : removed
                      ? ""
                      : prefix,
              rewrite === "remove live" ? "" : "Ready",
              "!",
            ];
        expect(delivered).toEqual(schedule === "queued" ? [expected.join("")] : expected);
        expect((await stream.result()).content).toMatchObject([
          { type: "text", text: expected.join("") },
        ]);
        await waitForDiagnosticEventsDrained();
        const expectedTiming = held
          ? [70, undefined, 30]
          : removed
            ? rewrite === "remove live"
              ? [90, undefined, 10]
              : [80, undefined, 20]
            : [undefined, releaseAt, undefined];
        expect.soft(timings).toEqual([expectedTiming]);
        await sdk.provider.forceFlush();
        const spans = sdk.exporter
          .getFinishedSpans()
          .filter((s) => s.name === "openclaw.model.call");
        expect(spans).toHaveLength(1);
        const attrs = spans[0]?.attributes;
        expect([
          attrs?.["openclaw.model_call.time_to_first_token_ms"],
          attrs?.["openclaw.model_call.time_to_first_token_upper_bound_ms"],
          attrs?.["openclaw.model_call.generation_duration_ms"],
        ]).toEqual(expectedTiming);
      } finally {
        stopClock();
        unsubscribe();
        setDiagnosticsEnabledForProcess(enabled);
      }
    },
  );
});

it.each(["reasoning", "tool", "tool-first", "text-first"] as const)(
  "keeps Ollama producer times before delayed EOF when restoring tool aliases (%s)",
  async (order) => {
    const produced = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(produced);
    const args = order === "reasoning" ? {} : { path: "here" };
    const tool_calls = [{ function: { name: "openclaw_ls", arguments: args } }];
    const text = { content: "answer" };
    const tool = { content: "", tool_calls };
    const messages =
      order === "reasoning"
        ? [{ ...tool, thinking: "plan" }]
        : order === "tool"
          ? [tool]
          : order === "tool-first"
            ? [tool, text]
            : [text, tool];
    let index = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const message = messages[index];
          if (!message) {
            clock.mockReturnValue(produced + 500);
            controller.close();
            return;
          }
          clock.mockReturnValue(produced + index * 40);
          index++;
          const done = index === messages.length;
          const record = JSON.stringify({
            model: "qwen3.5",
            message: { role: "assistant", ...message },
            done,
            ...(done ? { done_reason: "stop" } : {}),
          });
          controller.enqueue(new TextEncoder().encode(record + "\n"));
        },
      },
      { highWaterMark: 0 },
    );
    upstream.guardedFetch.mockResolvedValue({
      response: new Response(body),
      release: async () => {},
    });
    const stream = await createOllamaStreamFn("http://127.0.0.1:11434")(
      { ...model("ollama", "ollama", "qwen3.5"), reasoning: true },
      { ...context, tools: [{ name: "ls", description: "list", parameters: { type: "object" } }] },
    );
    const result = await stream.result();
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "toolCall", name: "ls" }),
    );
    expect(result.diagnostics?.map((entry) => entry.type) ?? []).not.toContain(
      "provider_output_snapshot",
    );
    clock.mockReturnValue(produced + 800);
    const times = [];
    const argumentsDelivered = [];
    for await (const event of stream) {
      const timing = getAssistantEventTimes(event);
      if (event.type === "thinking_delta" || event.type === "done") {
        times.push([event.type, timing?.first]);
      }
      if (event.type === "toolcall_delta") {
        argumentsDelivered.push(event.delta);
        expect(event.buffered).toBe(true);
        expect(timing?.snapshotAt).toBe(produced + (order === "text-first" ? 40 : 0));
        expect(timing?.provisional).toBeUndefined();
      }
      if (event.type === "text_delta") {
        expect(timing?.snapshotAt).toBe(order === "tool-first" ? produced : undefined);
        expect(timing?.provisional).toBe(order === "tool-first" ? true : undefined);
      }
    }
    expect(argumentsDelivered).toEqual([JSON.stringify(args)]);
    expect(times).toEqual([
      ...(order === "reasoning" ? [["thinking_delta", produced]] : []),
      ["done", produced + (messages.length - 1) * 40],
    ]);
  },
);

async function expectRequestAddress(
  target: Model,
  source: Parameters<typeof wrapStreamFnWithDiagnosticModelCallEvents>[0],
  expected: string | undefined,
) {
  const addresses: Array<string | undefined> = [];
  const enabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  const unsubscribe = onTrustedInternalDiagnosticEvent((event, _metadata, data) => {
    if (
      (event.type === "model.call.completed" || event.type === "model.call.error") &&
      event.runId === "transport-endpoint"
    ) {
      addresses.push(data.modelServerAddress);
    }
  });
  try {
    const call = wrapStreamFnWithDiagnosticModelCallEvents(source, {
      runId: "transport-endpoint",
      provider: target.provider,
      model: target.id,
      api: target.api,
      trace: createDiagnosticTraceContext(),
      nextCallId: () => "endpoint-call",
      config: {
        diagnostics: { enabled: true, otel: { enabled: true, captureModelServerAddress: true } },
      },
    });
    const stream = await call(target, context);
    const result = await stream.result();
    await waitForDiagnosticEventsDrained();

    expect(addresses).toEqual([expected]);
    return result;
  } finally {
    unsubscribe();
    setDiagnosticsEnabledForProcess(enabled);
  }
}

it.each([
  ["https://bedrock-runtime.us-east-1.amazonaws.com", undefined],
  ["https://custom.example.test/bedrock", "custom.example.test"],
] as const)("reports a Bedrock address only when the client uses %s", async (baseUrl, expected) => {
  const target = bedrockModel({ baseUrl });
  const send = mockStream();
  await expectRequestAddress(
    target,
    (_model, _context, request) =>
      streamBedrockForTest(target, context, { ...request, region: "us-west-2" }),
    expected,
  );
  expect(send).toHaveBeenCalledOnce();
});

function ollamaAnswer(id: string) {
  return Response.json({
    model: id,
    message: { role: "assistant", content: "ok" },
    done: true,
    done_reason: "stop",
  });
}

it.each([true, false])(
  "attributes only dispatched Ollama redirects with the provider policy (allowed=%s)",
  async (allowed) => {
    const target = {
      ...model("ollama", "ollama-fast", "fixture"),
      baseUrl: "https://initial.example.test",
    };
    const location = allowed
      ? "https://initial.example.test:8443/answer"
      : "https://other.example.test/answer";
    const fetchImpl = vi
      .fn<NonNullable<GuardedFetchOptions["fetchImpl"]>>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
      .mockResolvedValueOnce(ollamaAnswer(target.id));
    upstream.guardedFetch.mockImplementationOnce((request: GuardedFetchOptions) =>
      fetchWithSsrFGuard({
        ...request,
        fetchImpl,
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    );
    const result = await expectRequestAddress(
      target,
      createOllamaStreamFn(target.baseUrl),
      "initial.example.test",
    );
    expect(result.stopReason).toBe(allowed ? "stop" : "error");
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      target.baseUrl + "/api/chat",
      ...(allowed ? [location] : []),
    ]);
  },
);

it.each([false, true])(
  "attributes simulated Ollama dispatches to the final response host (retry=%s)",
  async (retry) => {
    const target = {
      ...model("ollama", "ollama-fast", "ollama/qwen2.5:0.5b"),
      baseUrl: "https://initial.example.test",
    };
    const initial = target.baseUrl + "/api/chat";
    const redirected = retry
      ? "https://fallback.example.test/api/chat"
      : "https://answer.example.test:8443/api/chat?route=private";
    const hops: string[] = [];
    upstream.guardedFetch.mockImplementation(async ({ url, onDispatch }: GuardedFetchOptions) => {
      const first = hops.length === 0;
      const finalUrl = first ? redirected : url;
      for (const hop of first ? [url, redirected] : [url]) {
        hops.push(hop);
        onDispatch?.(new URL(hop).origin);
      }
      return {
        response:
          retry && first
            ? Response.json({ error: "model 'ollama/qwen2.5:0.5b' not found" }, { status: 404 })
            : ollamaAnswer(target.id),
        finalUrl,
        release: async () => {},
      };
    });
    const result = await expectRequestAddress(
      target,
      createOllamaStreamFn(target.baseUrl),
      retry ? "initial.example.test" : "answer.example.test",
    );
    expect(result.content).toMatchObject([{ type: "text", text: "ok" }]);
    expect(hops).toEqual(retry ? [initial, redirected, initial] : [initial, redirected]);
  },
);

it.each([false, true])(
  "reports the last attempted Ollama hop on failure (dispatched=%s)",
  async (dispatched) => {
    const target = {
      ...model("ollama", "ollama", "fixture"),
      baseUrl: "https://router.example.test",
    };
    upstream.guardedFetch.mockImplementation(
      async (request: { onDispatch?: (origin: string) => void }) => {
        if (dispatched) {
          request.onDispatch?.("https://router.example.test");
          request.onDispatch?.("https://inference.example.test:8443");
        }
        throw new Error("connection failed");
      },
    );
    await expectRequestAddress(
      target,
      createOllamaStreamFn(target.baseUrl),
      dispatched ? "inference.example.test" : undefined,
    );
    expect(upstream.guardedFetch).toHaveBeenCalledOnce();
  },
);

it("attributes the Azure address to the selected request endpoint rather than the catalog", async () => {
  const target = model("azure-openai-responses", "azure-openai-responses");
  const provider = registry.getApiProvider(target.api);
  if (!provider) {
    throw new Error("Unregistered response client");
  }
  vi.stubEnv("AZURE_OPENAI_BASE_URL", "https://selected.openai.azure.com/openai/v1");
  respond(responsesResponse(true));
  try {
    await expectRequestAddress(
      target,
      (_model, _context, request) =>
        provider.streamSimple(target, context, { ...request, ...options }),
      "selected.openai.azure.com",
    );
    const input = upstream.fetch.mock.calls[0]?.[0];
    expect(new URL(input instanceof Request ? input.url : String(input)).hostname).toBe(
      "selected.openai.azure.com",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  model("openai-completions"),
  model("mistral-conversations", "mistral", "mistral-large-latest"),
  model("google-generative-ai", "google", "gemini-2.5-flash"),
  model("google-interactions", "google", "gemini-3-flash-preview"),
])("keeps the $api stop time when usage or EOF arrives later", async (target) => {
  const { api } = target;
  const provider = registeredProvider(target);
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const { signal } = new AbortController();
  const times = [100, 160, 810];
  const tick = () => {
    clock.mockReturnValue(times.shift() ?? 810);
  };
  if (api === "google-generative-ai") {
    upstream.google.mockResolvedValue(
      events(
        [
          { candidates: [{ content: { parts: [{ text: "reply" }] } }] },
          { candidates: [{ finishReason: "STOP" }] },
          { usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 } },
        ].map((chunk) => Object.assign(new GenerateContentResponse(), chunk)),
      ),
    );
  } else if (api === "google-interactions") {
    const records = [
      { event_type: "step.delta", delta: { type: "text", text: "reply" } },
      {
        event_type: "interaction.completed",
        interaction: {
          status: "completed",
          usage: { total_input_tokens: 3, total_output_tokens: 1, total_tokens: 4 },
        },
      },
    ];
    respond(
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              tick();
              const event = records.shift();
              if (event) {
                controller.enqueue(
                  new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"),
                );
              } else {
                controller.close();
              }
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
  } else {
    const chunk = {
      id: "chatcmpl-contract",
      object: "chat.completion.chunk",
      created: 1,
      model: target.id,
    };
    respond(
      sseResponse(
        {
          ...chunk,
          choices: [
            { index: 0, delta: { role: "assistant", content: "reply" }, finish_reason: null },
          ],
        },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        {
          ...chunk,
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        },
      ),
    );
  }
  const stop = api === "google-interactions" ? undefined : onLlmRequestActivity(signal, tick);
  try {
    const stream = provider.streamSimple(target, context, { ...options, signal });
    const timings = [];
    for await (const event of stream) {
      if (event.type === "text_delta" || event.type === "done") {
        timings.push([event.type, getAssistantEventTimes(event)?.last]);
      }
    }
    expect(await stream.result()).toMatchObject({
      stopReason: "stop",
      usage: { output: 1 },
      content: [{ type: "text", text: "reply" }],
    });
    expect(Date.now()).toBe(810);
    expect(timings).toEqual([
      ["text_delta", 100],
      ["done", 160],
    ]);
  } finally {
    stop?.();
  }
});

it.each(["", "visible\n", "```\n"])(
  "times only retained Responses seed text around an incomplete tool call (%j)",
  async (prefix) => {
    const target = model("openai-responses");
    const provider = registeredProvider(target);
    const seed = prefix + "<function=read><parameter=path>notes";
    const item = {
      id: "msg_tool",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: seed, annotations: [] }],
    };
    respond(
      sseResponse(
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { id: "resp_tool", status: "completed", output: [item] },
        },
      ),
    );
    const observation: ProviderRequestObservation = {};
    const invoke = wrapStreamFnPromoteStandaloneTextToolCalls(
      (_model, ctx, request) => provider.streamSimple(target, ctx, { ...request, ...options }),
      new Set(["read"]),
    );
    const stream = await invoke(
      target,
      {
        ...context,
        tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
      },
      providerRequestObservation.attach({}, observation),
    );
    for await (const _ of stream) {
    }
    const result = await stream.result();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual(
      prefix
        ? [
            expect.objectContaining({
              type: "text",
              text: prefix.startsWith("visible") ? prefix : seed,
            }),
          ]
        : [],
    );
    expect(observation.snapshot?.kind).toBe(prefix ? "initial" : undefined);
  },
);

it("ends managed Responses timing before terminal accounting", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const target = model("openai-responses");
  const request = { ...options, serviceTier: "priority" as const, sessionId: "timed-response" };
  responsesServiceTierObserver.set(request, () => {
    clock.mockReturnValue(180);
  });
  const item = { type: "message", id: "msg", role: "assistant", content: [] };
  respond(
    sseResponse(
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "reply" },
      {
        type: "response.completed",
        response: {
          id: "resp",
          status: "completed",
          service_tier: "priority",
          output: [{ ...item, content: [{ type: "output_text", text: "reply", annotations: [] }] }],
        },
      },
    ),
  );
  const { signal } = new AbortController();
  const times = [100, 100, 160];
  const stop = onLlmRequestActivity(signal, () => {
    clock.mockReturnValue(times.shift() ?? 160);
  });
  try {
    const stream = await createOpenAIResponsesTransportStreamFn()(target, context, {
      ...request,
      signal,
    });
    const timings = [];
    for await (const event of stream) {
      if (event.type === "text_delta" || event.type === "done") {
        timings.push([event.type, getAssistantEventTimes(event)?.last]);
      }
    }
    const result = await stream.result();
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(Date.now()).toBe(180);
    expect(timings).toEqual([
      ["text_delta", 100],
      ["done", 160],
    ]);
  } finally {
    stop();
  }
});

it("times a managed Completions stream at a split DONE marker before cleanup", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const target = model("openai-completions");
  const encoder = new TextEncoder();
  const chunk = {
    id: "chatcmpl-stop",
    object: "chat.completion.chunk",
    created: 1,
    model: target.id,
    choices: [{ index: 0, delta: { role: "assistant", content: "reply" }, finish_reason: null }],
  };
  let sink: ReadableStreamDefaultController<Uint8Array>;
  const send = (s: string) => sink.enqueue(encoder.encode(s));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      sink = controller;
      controller.enqueue(encoder.encode("data: " + JSON.stringify(chunk) + "\n\n"));
    },
    cancel() {
      clock.mockReturnValue(810);
    },
  });
  respond(new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const stream = await createOpenAICompletionsTransportStreamFn()(target, context, options);
  const timings = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      timings.push(getAssistantEventTimes(event)?.first);
      clock.mockReturnValue(160);
      send("data: [DO");
      send("NE]\n\n");
    } else if (event.type === "done") {
      timings.push(getAssistantEventTimes(event)?.last);
    }
  }
  const result = await stream.result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(Date.now()).toBe(810);
  expect(timings).toEqual([100, 160]);
});

function completionsResponse(withUsage: boolean) {
  return sseResponse({
    id: "chatcmpl-contract",
    object: "chat.completion.chunk",
    created: 1,
    model: "contract",
    choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    ...(withUsage ? { usage: { prompt_tokens: 37, completion_tokens: 5, total_tokens: 42 } } : {}),
  });
}

function responsesResponse(withUsage: boolean, seeds = [""], initial = false, livePrefix = false) {
  const completed = completedResponse("resp_contract");
  const parts = seeds.map((text) => ({ type: "output_text", text, annotations: [] }));
  const output = {
    type: "message",
    id: "msg_contract",
    role: "assistant",
    status: "completed",
    content: parts.map((part, index) => ({
      ...part,
      text: part.text + (index === parts.length - 1 ? "hello" : ""),
    })),
  };
  return sseResponse(
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...output, content: initial ? parts : [] },
    },
    ...(initial
      ? []
      : parts.flatMap((part, content_index) => {
          const live = livePrefix && content_index === 0;
          const added = {
            type: "response.content_part.added",
            output_index: 0,
            content_index,
            part: live ? { ...part, text: "" } : part,
          };
          return live
            ? [
                added,
                {
                  type: "response.output_text.delta",
                  output_index: 0,
                  content_index,
                  delta: part.text,
                },
              ]
            : [added];
        })),
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: parts.length - 1,
      delta: "hello",
    },
    { type: "response.output_item.done", output_index: 0, item: output },
    {
      ...completed,
      response: {
        id: "resp_contract",
        status: "completed",
        output: [output],
        ...(withUsage ? { usage: { input_tokens: 37, output_tokens: 5, total_tokens: 42 } } : {}),
      },
    },
  );
}

it.each(["openai-responses", "azure-openai-responses", "openai-chatgpt-responses"] as const)(
  "times only surviving snapshot text through %s output replacements",
  async (api) => {
    const target = model(api, api === "azure-openai-responses" ? api : "openai");
    const provider = registry.getApiProvider(api);
    if (!provider) {
      throw new Error("Unregistered response client");
    }
    const transform = (
      from: string | RegExp,
      to: string,
      recreate?: "chain" | "outer",
      seeds = ["First."],
      initial = false,
      livePrefix = false,
      observation: ProviderRequestObservation = {},
    ) => {
      respond(responsesResponse(true, seeds, initial, livePrefix));
      const invoke = wrapStreamFnTextTransforms({
        streamFn: (_model, _context, request) =>
          provider.streamSimple(target, context, {
            ...request,
            ...options,
            apiKey: api === "openai-chatgpt-responses" ? createJwt() : options.apiKey,
          }),
        output: [{ from, to }, ...(recreate === "chain" ? [{ from: /^/, to: "Kept." }] : [])],
      });
      const wrapped =
        recreate === "outer"
          ? wrapStreamFnTextTransforms({ streamFn: invoke, output: [{ from: /^/, to: "Kept." }] })
          : invoke;
      return wrapped(target, context, providerRequestObservation.attach({}, observation));
    };
    for (const { from, to, prefix, recreate, seeds, initial, livePrefix } of [
      { from: "First.", to: "", prefix: "" },
      { from: "First.", to: "", prefix: "First.", seeds: ["First.", "First."] },
      { from: "First.", to: "", prefix: "First.", seeds: ["First.", "First."], livePrefix: true },
      { from: "First.", to: "", prefix: "", seeds: ["Fir", "st."], initial: true },
      { from: "First.", to: "", prefix: "First.", seeds: ["First.", "First."], initial: true },
      { from: "First.", to: "Kept.", prefix: "Kept." },
      { from: /^First[.]$/, to: "", prefix: "First." },
      { from: /First[.](?!hello)/, to: "", prefix: "First." },
      { from: "First.", to: "", prefix: "Kept.", recreate: "chain" as const },
      { from: "First.", to: "", prefix: "Kept.", recreate: "outer" as const },
    ]) {
      const observation: ProviderRequestObservation = {};
      const stream = await transform(from, to, recreate, seeds, initial, livePrefix, observation);
      const deltas = [];
      for await (const event of stream) {
        if (event.type === "text_delta" && event.delta) {
          deltas.push([event.delta, getAssistantEventTimes(event)?.snapshotAt !== undefined]);
        }
      }
      expect(deltas).toEqual([[recreate ? "Kept.hello" : "hello", Boolean(prefix)]]);
      const result = await stream.result();
      expect(result.content).toMatchObject([{ type: "text", text: prefix + "hello" }]);
      expect(observation.snapshot?.kind).toBe(
        livePrefix ? "subsequent" : prefix && !recreate ? "initial" : undefined,
      );
      expect(result.diagnostics?.map((entry) => entry.type) ?? []).not.toContain(
        "provider_response_buffered",
      );
      expect(result.diagnostics?.map((entry) => entry.type) ?? []).not.toContain(
        "provider_output_snapshot",
      );
    }
    const sticky = await transform(/First[.]|he/y, "");
    const text = [];
    for await (const event of sticky) {
      if (event.type === "text_delta") {
        text.push(event.delta);
      }
    }
    expect(text).toEqual(["llo"]);
  },
);

function geminiChunk(withUsage: boolean) {
  return {
    candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }],
    ...(withUsage
      ? { usageMetadata: { promptTokenCount: 37, candidatesTokenCount: 5, totalTokenCount: 42 } }
      : {}),
  };
}

type Row = {
  name: string;
  api?: Api;
  field: string;
  measured: number;
  total: number;
  requiresUsage?: boolean;
  unmeasuredCase?: string;
  run: (withUsage: boolean) => Promise<AssistantMessage>;
};

const rows: Row[] = [
  {
    name: "anthropic-messages",
    api: "anthropic-messages",
    field: "message.usage.input_tokens + cache_read_input_tokens + cache_creation_input_tokens",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      respond(
        createAnthropicResponse([
          {
            type: "message_start",
            message: {
              id: "msg_contract",
              model: anthropicModel.id,
              ...(withUsage
                ? {
                    usage: {
                      input_tokens: 20,
                      cache_read_input_tokens: 10,
                      cache_creation_input_tokens: 7,
                      output_tokens: 0,
                    },
                  }
                : {}),
            },
          },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "hello" } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            ...(withUsage ? { usage: { output_tokens: 5 } } : {}),
          },
          { type: "message_stop" },
        ]),
      );
      return builtin({ ...anthropicModel, reasoning: false });
    },
  },
  {
    name: "openai-completions",
    api: "openai-completions",
    field: "usage.prompt_tokens",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      respond(completionsResponse(withUsage));
      return builtin(model("openai-completions"));
    },
  },
  {
    name: "mistral-conversations",
    api: "mistral-conversations",
    field: "usage.prompt_tokens",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      respond(
        sseResponse({
          id: "mistral-contract",
          object: "chat.completion.chunk",
          created: 1,
          model: "mistral-large-latest",
          choices: [
            { index: 0, finish_reason: "stop", delta: { role: "assistant", content: "hello" } },
          ],
          ...(withUsage
            ? { usage: { prompt_tokens: 37, completion_tokens: 5, total_tokens: 42 } }
            : {}),
        }),
      );
      return builtin(model("mistral-conversations", "mistral", "mistral-large-latest"));
    },
  },
  ...(["openai-responses", "azure-openai-responses", "openai-chatgpt-responses"] as const).map(
    (api): Row => ({
      name: api,
      api,
      field: "response.usage.input_tokens",
      measured: 37,
      total: 42,
      run: async (withUsage) => {
        respond(responsesResponse(withUsage));
        return builtin(
          model(api, api === "azure-openai-responses" ? "azure-openai-responses" : "openai"),
          api === "openai-chatgpt-responses" ? createJwt() : options.apiKey,
        );
      },
    }),
  ),
  ...(["google-generative-ai", "google-vertex"] as const).map((api): Row => ({
    name: api,
    api,
    field: "usageMetadata.promptTokenCount",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      upstream.google.mockResolvedValue(
        events([Object.assign(new GenerateContentResponse(), geminiChunk(withUsage))]),
      );
      return builtin(
        model(api, api === "google-vertex" ? "google-vertex" : "google", "gemini-2.5-flash"),
      );
    },
  })),
  {
    name: "google-interactions",
    api: "google-interactions",
    field: "interaction.usage.total_input_tokens",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      respond(
        sseResponse(
          { event_type: "step.delta", delta: { type: "text", text: "hello" } },
          {
            event_type: "interaction.completed",
            interaction: {
              status: "completed",
              ...(withUsage
                ? { usage: { total_input_tokens: 37, total_output_tokens: 5, total_tokens: 42 } }
                : {}),
            },
          },
        ),
      );
      return builtin(model("google-interactions", "google", "gemini-3-flash-preview"));
    },
  },
  {
    name: "bedrock",
    field: "metadata.usage.inputTokens",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      mockStream([
        startEvent,
        textDelta("hello"),
        stopEvent,
        ...(withUsage
          ? [{ metadata: { usage: { inputTokens: 37, outputTokens: 5, totalTokens: 42 } } }]
          : []),
      ]);
      return streamBedrockForTest(bedrockModel(), context, { region: "us-east-1" }).result();
    },
  },
  {
    name: "ollama",
    field: "prompt_eval_count",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      upstream.guardedFetch.mockResolvedValue({
        response: new Response(
          JSON.stringify({
            model: "qwen3.5",
            message: { role: "assistant", content: "hello" },
            done: true,
            done_reason: "stop",
            ...(withUsage ? { prompt_eval_count: 37, eval_count: 5 } : {}),
          }) + "\n",
        ),
        release: async () => {},
      });
      const stream = await createOllamaStreamFn("http://127.0.0.1:11434")(
        model("ollama", "ollama", "qwen3.5"),
        context,
        options,
      );
      return stream.result();
    },
  },
  {
    name: "lmstudio",
    field: "usage.prompt_tokens (delegated openai-completions)",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      respond(completionsResponse(withUsage));
      const run = wrapLmstudioInferencePreload({
        provider: "lmstudio",
        modelId: "qwen3.5-0.8b",
        config: {
          models: {
            providers: {
              lmstudio: {
                baseUrl: "http://127.0.0.1:1234/v1",
                models: [],
                params: { preload: false },
              },
            },
          },
        },
      });
      const stream = await run(streamModel("http://127.0.0.1:1234/v1"), context, {
        ...options,
        responseFormat: { type: "object", properties: {} },
      });
      return stream.result();
    },
  },
  {
    name: "radius",
    field: "done.usage.input + cacheRead + cacheWrite",
    measured: 64,
    total: 76,
    unmeasuredCase: "zero prompt usage (terminal requires numeric counts)",
    run: async (withUsage) => {
      respond(
        sseResponse(
          { type: "start" },
          { type: "text_start", contentIndex: 0 },
          { type: "text_delta", contentIndex: 0, delta: "hello" },
          { type: "text_end", contentIndex: 0, content: "hello" },
          {
            type: "done",
            reason: "stop",
            usage: withUsage
              ? radiusUsage
              : {
                  ...radiusUsage,
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                },
          },
        ),
      );
      return createRadiusStreamFn()(
        { ...model("pi-messages", "radius"), baseUrl: radiusBaseUrl },
        context,
        options,
      ).result();
    },
  },
  {
    name: "apple-fm",
    field: "native result.inputTokens (required by resultSchema)",
    measured: 37,
    total: 42,
    requiresUsage: true,
    run: async () => {
      const stream = await createAppleFmStream({
        run: async () => ({
          text: "hello",
          toolCalls: [],
          inputTokens: 37,
          outputTokens: 5,
        }),
      })(model("openai-completions", "apple-fm", "system"), context, options);
      return stream.result();
    },
  },
  {
    name: "google-plugin",
    field: "usageMetadata.promptTokenCount",
    measured: 37,
    total: 42,
    run: async (withUsage) => {
      respond(sseResponse(geminiChunk(withUsage)));
      const stream = await createGoogleGenerativeAiTransportStreamFn()(
        {
          ...model("google-generative-ai", "google", "gemini-2.5-flash"),
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        },
        context,
        options,
      );
      return stream.result();
    },
  },
];

describe("completed transport context-usage contract", () => {
  it("covers exactly the registered built-in APIs", () => {
    expect(
      registry
        .getApiProviders()
        .map(({ api }) => api)
        .toSorted(),
    ).toEqual(rows.flatMap(({ api }) => (api ? [api] : [])).toSorted());
  });

  const cases = rows.flatMap(
    ({ name, field, run, measured, total, requiresUsage, unmeasuredCase }) =>
      (requiresUsage ? [true] : [true, false]).map((withUsage) => ({
        name,
        field,
        run,
        measured,
        total,
        withUsage,
        case: withUsage ? "measured usage" : (unmeasuredCase ?? "no usage"),
      })),
  );
  it.each(cases)("$name: $case [$field]", async ({ run, withUsage, measured, total }) => {
    const result = await run(withUsage);
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "hello" })]),
    );
    expect(result.usage.contextUsage).toEqual(
      withUsage
        ? { state: "available", promptTokens: measured, totalTokens: total }
        : { state: "unavailable" },
    );
  });
});

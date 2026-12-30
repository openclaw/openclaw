/// <reference lib="esnext.array" />

import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { expectDefined } from "@openclaw/normalization-core";
import type { AssistantMessageEvent } from "openclaw/plugin-sdk/llm";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { onLlmRequestActivity } from "openclaw/plugin-sdk/provider-stream-shared";
import type { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { requestBodyText, withServer } from "openclaw/plugin-sdk/test-env";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../../test-support/model-provider-config.test-support.js";
import { createModel } from "../model.test-support.js";

const { fetchWithSsrFGuardMock } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

import { buildOllamaModelDefinition } from "./provider-models.js";
import {
  buildAssistantMessage,
  createOllamaStreamFn,
  isOllamaCompatProvider,
} from "./stream-api.js";
import type { OllamaLocalService } from "./stream-registration.js";
import {
  createConfiguredOllamaCompatStreamWrapper,
  createConfiguredOllamaStreamFn,
} from "./stream.runtime.js";

function makeOllamaResponse({
  done_reason,
  ...message
}: Partial<Omit<Parameters<typeof buildAssistantMessage>[0]["message"], "role">> & {
  done_reason?: string;
}) {
  return chunk(
    { content: "", ...message },
    { done: true, prompt_eval_count: 100, eval_count: 50, done_reason },
  );
}

function chunk(
  message: Omit<Parameters<typeof buildAssistantMessage>[0]["message"], "role">,
  metadata: Partial<Parameters<typeof buildAssistantMessage>[0]> = {},
) {
  return {
    model: "qwen3.5",
    created_at: "2026-01-01T00:00:00Z",
    message: { role: "assistant" as const, ...message },
    done: false,
    ...metadata,
  };
}

function terminalChunk(metadata: Partial<Parameters<typeof buildAssistantMessage>[0]> = {}) {
  return chunk({ content: "" }, { done: true, done_reason: "stop", ...metadata });
}

const readEvents = async (stream: ReturnType<ReturnType<typeof createOllamaStreamFn>>) =>
  Array.fromAsync(await stream);

const userContext = (content = "test") => ({
  messages: [{ role: "user" as const, content, timestamp: 0 }],
});
const realContext = userContext();
const toolContext = (name: string, parameters: Record<string, unknown> = { type: "object" }) => ({
  ...realContext,
  tools: [{ name, description: name, parameters }],
});
const requestEvents = (
  streamFn: ReturnType<typeof createOllamaStreamFn>,
  options: Parameters<ReturnType<typeof createOllamaStreamFn>>[2] = {},
) => readEvents(streamFn(STREAM_MODEL, realContext, options));

async function withNativeServer(
  handler: Parameters<typeof withServer>[0],
  run: (streamFn: ReturnType<typeof createOllamaStreamFn>) => Promise<void>,
  headers?: Record<string, string>,
) {
  const { fetchWithSsrFGuard } = await vi.importActual<
    typeof import("openclaw/plugin-sdk/ssrf-runtime")
  >("openclaw/plugin-sdk/ssrf-runtime");
  fetchWithSsrFGuardMock.mockImplementation(fetchWithSsrFGuard);
  await withServer(handler, (baseUrl) => run(createOllamaStreamFn(baseUrl, headers)));
}

const denseChunks = () => [
  ...Array.from({ length: 65 }, () => chunk({ content: "x" })),
  makeOllamaResponse({}),
];

const MODEL_INFO = { api: "ollama", provider: "ollama", id: "qwen3.5" };
const STREAM_MODEL = {
  ...createModel("qwen3.5", "qwen3.5", { reasoning: true, contextWindow: 65536 }),
  api: "ollama",
  provider: "ollama",
  baseUrl: "http://127.0.0.1:11434",
} satisfies ProviderRuntimeModel;

afterEach(() => {
  fetchWithSsrFGuardMock.mockReset();
  vi.useRealTimers();
});

function makeNdjsonBody(chunks: Array<Record<string, unknown>>) {
  return chunks.map((record) => JSON.stringify(record) + "\n").join("");
}

function mockResponse(
  chunks: Array<Record<string, unknown>>,
  extras: Partial<Awaited<ReturnType<typeof fetchWithSsrFGuard>>> = {},
) {
  fetchWithSsrFGuardMock.mockResolvedValue({
    response: new Response(makeNdjsonBody(chunks)),
    release: async () => {},
    ...extras,
  });
}

const sentBody = () =>
  JSON.parse(requestBodyText(fetchWithSsrFGuardMock.mock.calls[0]?.[0].init?.body));
const doneEvent = (events: AssistantMessageEvent[]) =>
  events.find((event) => event.type === "done");

function expectEventTypes(events: AssistantMessageEvent[], types: string) {
  expect(events.map((event) => event.type)).toEqual(types.split(" "));
}

async function successfulRequest(
  model: ProviderRuntimeModel,
  options: Parameters<ReturnType<typeof createOllamaStreamFn>>[2] = {},
  context: Parameters<ReturnType<typeof createOllamaStreamFn>>[1] = realContext,
  streamFn = createOllamaStreamFn(model.baseUrl),
) {
  mockResponse([makeOllamaResponse({ content: "ok", done_reason: "stop" })]);
  expect((await (await streamFn(model, context, options)).result()).stopReason).toBe("stop");
  return sentBody();
}

function startMockStream(
  chunks: Array<Record<string, unknown>>,
  options: Parameters<ReturnType<typeof createOllamaStreamFn>>[2] = {},
  context: Parameters<ReturnType<typeof createOllamaStreamFn>>[1] = realContext,
  model: ProviderRuntimeModel = STREAM_MODEL,
) {
  mockResponse(chunks);
  return createOllamaStreamFn(model.baseUrl)(model, context, options);
}

const streamOllamaEvents = (...args: Parameters<typeof startMockStream>) =>
  readEvents(startMockStream(...args));

it.each([
  ["http://localhost:11434", true],
  ["http://127.0.0.1:11434", true],
  ["http://127.0.0.2:11434", true],
  ["http://[::1]:11434", true],
  ["http://[::ffff:127.0.0.2]:11434", true],
  ["http://10.0.0.1:11434", false],
  ["http://127.0.0.1.evil.com:11434", false],
] as const)("classifies %s as Ollama-compatible=%s", (baseUrl, expected) => {
  expect(isOllamaCompatProvider({ provider: "custom", baseUrl })).toBe(expected);
});

it("preserves the Ollama model namespace on a custom provider", async () => {
  const body = await successfulRequest({
    ...STREAM_MODEL,
    provider: "ollama-fast",
    id: "ollama/team-vision:latest",
  });
  expect(body.model).toBe("ollama/team-vision:latest");
});

it.each([
  [404, "model 'ollama/qwen2.5:0.5b' not found", true],
  [404, "route not found", false],
  [404, "model 'other' not found", false],
  [503, "model 'ollama/qwen2.5:0.5b' not found", false],
] as const)(
  "only retries the Ollama shortcut for a missing exact model (%i, %s)",
  async (status, error, retry) => {
    const release = vi.fn();
    fetchWithSsrFGuardMock.mockResolvedValueOnce({
      response: Response.json({ error }, { status }),
      release,
    });
    mockResponse([makeOllamaResponse({ content: "hello", done_reason: "stop" })]);
    const model = { ...STREAM_MODEL, provider: "ollama-fast", id: "ollama/qwen2.5:0.5b" };
    const result = await (
      await createOllamaStreamFn(model.baseUrl)(model, realContext, { apiKey: "ollama" })
    ).result();
    const bodies = fetchWithSsrFGuardMock.mock.calls.map(([request]) =>
      JSON.parse(requestBodyText(request.init.body)),
    );
    expect(bodies.map((body) => body.model)).toEqual(
      retry ? [model.id, "qwen2.5:0.5b"] : [model.id],
    );
    expect(result.stopReason).toBe(retry ? "stop" : "error");
    expect(release).toHaveBeenCalledTimes(1);
    if (retry) {
      expect(bodies[1]).toEqual({ ...bodies[0], model: "qwen2.5:0.5b" });
    } else if (error.includes("ollama/")) {
      expect(result.errorMessage).toContain("***/qwen2.5:0.5b");
      expect(result.errorMessage).not.toContain(model.id);
    }
  },
);

describe("buildAssistantMessage", () => {
  it.each(["From thinking field", ""])("prefers thinking=%s over reasoning", (thinking) => {
    const response = makeOllamaResponse({
      thinking,
      reasoning: "From reasoning field",
      content: "Answer",
    });
    expect(buildAssistantMessage(response, MODEL_INFO).content).toEqual([
      ...(thinking ? [{ type: "thinking", thinking }] : []),
      { type: "text", text: "Answer" },
    ]);
  });

  it("keeps a length stop authoritative over complete-looking tool calls", () => {
    const response = makeOllamaResponse({
      done_reason: "length",
      tool_calls: [{ function: { name: "read", arguments: { path: "README.md" } } }],
    });
    expect(buildAssistantMessage(response, MODEL_INFO).stopReason).toBe("length");
  });
});

describe("createOllamaStreamFn thinking events", () => {
  it("measures generation from reported output and decode time only", async () => {
    const events = await streamOllamaEvents([
      chunk({ content: "ok" }),
      {
        ...makeOllamaResponse({}),
        prompt_eval_duration: 3_000_000_000,
        eval_duration: 2_000_000_000,
        load_duration: 4_000_000_000,
      },
    ]);
    expect(doneEvent(events)?.message.usage.generationTokensPerSecond).toBe(25);
  });

  it.each([{ remote_model: "upstream" }, { remote_host: "https://ollama.com" }])(
    "omits generation speed when a local Ollama alias reports an upstream",
    async (upstream) => {
      const events = await streamOllamaEvents([
        { ...makeOllamaResponse({ content: "ok" }), ...upstream, eval_duration: 2_000_000_000 },
      ]);
      const usage = doneEvent(events)?.message.usage;
      expect(usage?.output).toBe(50);
      expect(usage?.generationTokensPerSecond).toBeUndefined();
    },
  );

  it.each([
    ["https://hosted.example", "qwen3.5"],
    [STREAM_MODEL.baseUrl, "qwen3.5:cloud"],
  ])("omits generation speed for hosted Ollama (%s, %s)", async (baseUrl, id) => {
    const events = await streamOllamaEvents(
      [{ ...makeOllamaResponse({ content: "ok" }), eval_duration: 2_000_000_000 }],
      {},
      realContext,
      { ...STREAM_MODEL, baseUrl, id },
    );
    const terminal = doneEvent(events);
    expect(terminal?.message.usage.output).toBe(50);
    expect(terminal?.message.usage.generationTokensPerSecond).toBeUndefined();
  });

  it.each([
    [
      { prompt_eval_duration: 1_250_000, eval_duration: 2_500_000, load_duration: 900_000_000 },
      3.75,
    ],
    [{ prompt_eval_duration: 1 }, undefined],
    [{ prompt_eval_duration: -1, eval_duration: 1 }, undefined],
    [{ prompt_eval_duration: Number.MAX_VALUE, eval_duration: Number.MAX_VALUE }, undefined],
  ] as const)("uses only valid final processing timing: %j", async (timing, processingMs) => {
    const events = await streamOllamaEvents([
      chunk({ content: "ok" }, { prompt_eval_duration: 1_000_000, eval_duration: 2_000_000 }),
      { ...makeOllamaResponse({}), ...timing },
    ]);
    const terminal = doneEvent(events);
    expect(terminal).toMatchObject({ message: { content: [{ type: "text", text: "ok" }] } });
    if (processingMs === undefined) {
      expect(terminal).not.toHaveProperty("message.diagnostics");
    } else {
      expect(terminal?.message.diagnostics).toEqual([
        { type: "provider_timing", timestamp: expect.any(Number), details: { processingMs } },
      ]);
    }
  });

  it.each([undefined, "Private reasoning"])(
    "keeps native tool narration unsigned with reasoning %s",
    async (thinking) => {
      const path = "README.md";
      const events = await streamOllamaEvents(
        [
          chunk({ content: "Let me ", thinking }),
          chunk({ content: "read README.md." }),
          makeOllamaResponse({
            tool_calls: [{ function: { name: "read", arguments: { path } } }],
          }),
        ],
        {},
        toolContext("read"),
      );
      const done = doneEvent(events);
      expect(events.find((event) => event.type === "toolcall_delta")).toMatchObject({
        buffered: true,
      });
      expect(
        events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : [])).join(""),
      ).toBe("Let me read README.md.");
      expect(
        events.find((event) => event.type === "toolcall_delta")?.partial.content,
      ).toContainEqual(expect.objectContaining({ partialJson: JSON.stringify({ path }) }));
      expect(done?.message.content).toEqual([
        ...(thinking ? [{ type: "thinking", thinking: "Private reasoning" }] : []),
        { type: "text", text: "Let me read README.md." },
        { type: "toolCall", id: expect.any(String), name: "read", arguments: { path } },
      ]);
    },
  );

  it.each(["stop", "length"])(
    "keeps text before reasoning deliverable at a %s terminal",
    async (done_reason) => {
      const events = await streamOllamaEvents([
        chunk({ content: "Visible answer" }),
        makeOllamaResponse({ thinking: "Late reasoning", done_reason }),
      ]);
      const done = doneEvent(events);
      expect(done).toMatchObject({
        reason: done_reason,
        message: {
          stopReason: done_reason,
          content: [
            { type: "thinking", thinking: "Late reasoning" },
            { type: "text", text: "Visible answer" },
          ],
        },
      });
      expect(
        done?.message.content.find((block) => block.type === "text")?.textSignature,
      ).toBeUndefined();
    },
  );

  it.each([
    { stream: true, terminalOnly: true, buffered: true },
    { stream: false, terminalOnly: true, buffered: true },
    { stream: false, terminalOnly: false, buffered: true },
    { stream: true, terminalOnly: false, buffered: undefined },
  ])(
    "classifies Ollama output with stream=$stream and terminalOnly=$terminalOnly",
    async ({ stream, terminalOnly, buffered }) => {
      const output = { thinking: "plan", content: "answer" };
      const events = await streamOllamaEvents(
        terminalOnly
          ? [makeOllamaResponse({ ...output, done_reason: "stop" })]
          : [chunk(output), terminalChunk()],
        { onPayload: (payload) => ({ ...(typeof payload === "object" && payload), stream }) },
      );
      expect(sentBody().stream).toBe(stream);
      expect(
        events
          .filter((event) => event.type === "thinking_delta" || event.type === "text_delta")
          .map((event) => [event.delta, event.buffered]),
      ).toEqual([
        ["plan", buffered],
        ["answer", buffered],
      ]);
    },
  );

  it.each([
    { thinking: "\n", buffered: true },
    { thinking: "plan", buffered: false },
  ])("classifies terminal text after thinking=$thinking", async ({ thinking, buffered }) => {
    const events = await streamOllamaEvents([
      chunk({ content: "", thinking }),
      makeOllamaResponse({ content: "answer", done_reason: "stop" }),
    ]);
    const answer = events.find((event) => event.type === "text_delta");
    expect(answer?.delta).toBe("answer");
    expect(answer?.buffered === true).toBe(buffered);
  });

  it("emits thinking_start, thinking_delta, and thinking_end events for thinking content", async () => {
    const thinkingChunks = [
      chunk({ content: "", thinking: "Step 1" }),
      chunk({ content: "", thinking: " and step 2" }),
      chunk({ content: "The answer", thinking: "" }),
      terminalChunk({ prompt_eval_count: 10, eval_count: 5 }),
    ];

    const events = await streamOllamaEvents(thinkingChunks);
    expectEventTypes(
      events,
      "start thinking_start thinking_delta thinking_delta thinking_end text_start text_delta text_end done",
    );
    expect(events.filter((e) => e.type === "thinking_delta").map((e) => e.delta)).toEqual([
      "Step 1",
      " and step 2",
    ]);

    expect(events.find((e) => e.type === "thinking_start")).toMatchObject({ contentIndex: 0 });
    expect(events.find((e) => e.type === "text_start")).toMatchObject({ contentIndex: 1 });
    expect(doneEvent(events)?.message.content).toEqual([
      { type: "thinking", thinking: "Step 1 and step 2" },
      { type: "text", text: "The answer" },
    ]);
  });

  it.each([
    ["search_docs", '[search_docs]\n{"query":"x"}\n[END_TOOL_REQUEST]', { query: "x" }],
    ["read", 'commentary to=read code {"path":"x"}', { path: "x" }],
  ] as const)("promotes standalone %s text to a tool call", async (name, raw, args) => {
    const events = await streamOllamaEvents(
      [chunk({ content: raw }), terminalChunk({ prompt_eval_count: 10, eval_count: 5 })],
      {},
      toolContext(name, { type: "object", properties: {} }),
    );
    expectEventTypes(events, "start toolcall_start toolcall_delta toolcall_end done");
    expect(events.find((event) => event.type === "toolcall_delta")).toMatchObject({
      buffered: true,
    });
    expect(doneEvent(events)).toMatchObject({
      reason: "toolUse",
      message: { stopReason: "toolUse", content: [{ type: "toolCall", name, arguments: args }] },
    });
  });

  it("preserves a fenced Ollama text tool call as visible text", async () => {
    const text = [
      "```powershell",
      'exec(command="echo hello", title="Echo command", workdir="C:\\workspace")',
      "```",
    ].join("\n");
    const events = await streamOllamaEvents(
      [makeOllamaResponse({ content: text })],
      {},
      toolContext("exec", { type: "object", properties: {} }),
    );

    expectEventTypes(events, "start text_start text_delta text_end done");
    expect(doneEvent(events)).toMatchObject({
      reason: "stop",
      message: { stopReason: "stop", content: [{ type: "text", text }] },
    });
  });

  it("refreshes the guarded-fetch idle timeout for each streamed Ollama response", async () => {
    const chunks = [
      chunk({ content: "Hello" }),
      chunk({ content: " world" }),
      makeOllamaResponse({ content: "" }),
    ];
    const refreshTimeout = vi.fn();
    const controller = new AbortController();
    const onActivity = vi.fn();
    const unsubscribe = onLlmRequestActivity(controller.signal, onActivity);
    mockResponse(chunks, { refreshTimeout });
    try {
      const events = await requestEvents(createOllamaStreamFn(STREAM_MODEL.baseUrl), {
        signal: controller.signal,
      });
      expect(doneEvent(events)).toBeDefined();
    } finally {
      unsubscribe();
    }

    expect(refreshTimeout).toHaveBeenCalledTimes(chunks.length);
    expect(onActivity).toHaveBeenCalledTimes(chunks.length);
  });

  it("omits a deleted model header from a real Ollama request", async () => {
    let received: string | string[] | undefined = "request not received";
    await withNativeServer(
      (request, response) => {
        received = request.headers["x-proxy-auth"];
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(`${JSON.stringify(makeOllamaResponse({ content: "ok" }))}\n`);
      },
      async (streamFn) => {
        const events = await requestEvents(streamFn, { headers: { "x-proxy-auth": null } });
        expect(events.some((event) => event.type === "done")).toBe(true);
      },
      { "X-Proxy-Auth": "removed" },
    );
    expect(received).toBeUndefined();
  });

  it("redacts reflected credentials from a real non-2xx Ollama response", async () => {
    const configuredSecret = "stream-transport-configured-secret";
    const bearerCredential = "stream-transport-bearer-secret";
    let receivedHeaders: IncomingHttpHeaders | undefined;
    await withNativeServer(
      (request, response) => {
        receivedHeaders = request.headers;
        response.writeHead(429, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: "rate limit exceeded",
            configuredEcho: configuredSecret,
            bearerEcho: bearerCredential,
          }),
        );
      },
      async (streamFn) => {
        const events = await requestEvents(streamFn, { apiKey: bearerCredential });

        const errorEvent = events.find((event) => event.type === "error");
        expect(receivedHeaders?.["x-proxy-auth"]).toBe(configuredSecret);
        expect(receivedHeaders?.authorization).toBe(`Bearer ${bearerCredential}`);
        expect(errorEvent?.error?.errorMessage).toMatch(/^429\b/);
        expect(errorEvent?.error?.errorMessage).toContain("rate limit exceeded");
        expect(errorEvent?.error?.errorMessage).not.toContain(configuredSecret);
        expect(errorEvent?.error?.errorMessage).not.toContain(bearerCredential);
      },
      { "X-Proxy-Auth": configuredSecret },
    );
  });

  it("redacts reflected request headers from streamed Ollama errors", async () => {
    const bearer = "review.???~~~?";
    const custom = "custom/+key?value-with-tail";
    await withNativeServer(
      (req, res) => {
        const proxyAuth = req.headers["x-proxy-auth"];
        if (req.headers.authorization !== `Bearer ${bearer}` || proxyAuth !== custom) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        const standard = Buffer.from(bearer).toString("base64");
        const url = Buffer.from(bearer).toString("base64url");
        const encoded = [standard, standard.slice(0, -1), url, `${url}=`].join(" ");
        const twice = encodeURIComponent(encodeURIComponent(proxyAuth)).replace("%252F", "%252f");
        let escaped = "";
        for (let i = 0; i < bearer.length; i++) {
          escaped += `\\u${bearer.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`;
        }
        const error = `stream echoed ${req.headers.authorization} ${proxyAuth}: ${encoded} (${proxyAuth.slice(0, 18)}...) ${twice} ${escaped}; retry id%252f7 \\u004a`;
        res.end(`${JSON.stringify({ error, status: 503 })}\n`);
      },
      async (streamFn) => {
        const events = await requestEvents(streamFn, { apiKey: bearer });
        const error =
          "stream echoed *** ***: *** *** *** *** (***...) *** ***; retry id%252f7 \\u004a";
        expect(events).toMatchObject([
          {
            type: "error",
            error: {
              errorMessage: `503: ${error}`,
              errorBody: JSON.stringify({ error, status: 503 }),
            },
          },
        ]);
        const surfaced = JSON.stringify(events);
        expect(surfaced.includes(bearer)).toBe(false);
        expect(surfaced.includes(custom)).toBe(false);
      },
      { "X-Proxy-Auth": custom },
    );
  });

  it("rejects incomplete UTF-8 after a real terminal Ollama response", async () => {
    let corrupted = true;
    await withNativeServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        const valid = Buffer.from(`${JSON.stringify(makeOllamaResponse({ content: "ok" }))}\n`);
        response.end(corrupted ? Buffer.concat([valid, Buffer.from([0xc3])]) : valid);
      },
      async (streamFn) => {
        const readEventTypes = async () =>
          (await requestEvents(streamFn)).map((event) => event.type);

        expect(await readEventTypes()).toContain("error");
        corrupted = false;
        expect(await readEventTypes()).toContain("done");
      },
    );
  });

  it.each(["caller abort", "dropped socket"] as const)(
    "preserves streamed text after a real native %s",
    async (ending) => {
      const caller = new AbortController();
      let serverResponse: ServerResponse | undefined;
      await withNativeServer(
        (_request, response) => {
          serverResponse = response;
          response.writeHead(200, { "content-type": "application/x-ndjson" });
          response.write(
            makeNdjsonBody([chunk({ content: "Hello " }), chunk({ content: "world." })]),
          );
        },
        async (streamFn) => {
          const stream = await streamFn(STREAM_MODEL, realContext, { signal: caller.signal });
          const events: AssistantMessageEvent[] = [];
          let observedText = "";
          let interrupted = false;
          for await (const event of stream) {
            events.push(event);
            if (event.type === "text_delta") {
              observedText += event.delta;
            }
            if (!interrupted && observedText === "Hello world.") {
              interrupted = true;
              if (ending === "caller abort") {
                caller.abort();
              } else {
                expectDefined(serverResponse, "Ollama response").destroy();
              }
            }
          }

          expect(await stream.result()).toMatchObject({
            stopReason: ending === "caller abort" ? "aborted" : "error",
            content: [{ type: "text", text: "Hello world." }],
          });
          expect(interrupted).toBe(true);
          expect(observedText).toBe("Hello world.");
          expect(events.map((event) => event.type).join(" ")).toMatch(
            /^start text_start(?: text_delta)+ text_end error$/,
          );
          expect(events.at(-2)).toMatchObject({
            contentIndex: 0,
            content: "Hello world.",
          });
        },
      );
    },
  );

  it.each([true, false])(
    "enforces the real native idle deadline with progress=%s",
    async (progress) => {
      await withNativeServer(
        (_request, response) => {
          response.writeHead(200, { "content-type": "application/x-ndjson" });
          let chunkIndex = 0;
          response.write(makeNdjsonBody([chunk({ content: "partial" })]));
          if (progress) {
            const timer = setInterval(() => {
              if (++chunkIndex === 24) {
                response.end(makeNdjsonBody([makeOllamaResponse({ content: "" })]));
              } else {
                response.write(makeNdjsonBody([chunk({ content: String(chunkIndex) })]));
              }
            }, 250);
            response.once("close", () => clearInterval(timer));
          }
        },
        async (streamFn) => {
          const events = await requestEvents(streamFn, {
            requestTimeoutMs: progress ? 5_000 : 120,
          } as never);
          if (progress) {
            expect(events.at(-1)?.type).toBe("done");
          } else {
            expectEventTypes(events, "start text_start text_delta text_end error");
            expect(events.at(-1)).toMatchObject({
              error: {
                stopReason: "error",
                content: [{ type: "text", text: "partial" }],
              },
            });
          }
        },
      );
    },
    20_000,
  );

  it("reports caller aborts during dense native stream processing as aborted", async () => {
    const controller = new AbortController();
    const stream = startMockStream(denseChunks(), { signal: controller.signal });

    setTimeout(() => {
      controller.abort();
    }, 0);

    const events = await readEvents(stream);

    expect(events.at(-1)).toMatchObject({
      type: "error",
      reason: "aborted",
      error: { stopReason: "aborted" },
    });
  });

  it("aborts before dispatch while the payload hook is pending", async () => {
    const controller = new AbortController();
    const stream = startMockStream([], {
      signal: controller.signal,
      onPayload: () => {
        queueMicrotask(() => controller.abort());
        return Promise.withResolvers<undefined>().promise;
      },
    });
    expect((await readEvents(stream)).at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, undefined, 12, 6],
    [77, 19, 77, 19, 0, 96],
    [0, 0, 0, 0, 0, 0],
    [undefined, 19, 12, 19],
    [77, undefined, 77, 6],
    [-1, 19, 12, 19],
    [77, -1, 77, 6],
    [100, 50, 20, 50, 80, 150],
  ])(
    "resolves provider counters %s/%s independently of CJK estimates and cache provenance",
    async (
      promptCount,
      completionCount,
      expectedInput,
      expectedOutput,
      cacheRead = 0,
      totalTokens?: number,
    ) => {
      const events = await streamOllamaEvents(
        [
          chunk({ content: "你好世界测试" }),
          terminalChunk({
            prompt_eval_count: promptCount,
            eval_count: completionCount,
            ...(cacheRead ? { prompt_eval_cached_count: cacheRead } : {}),
          }),
        ],
        {},
        userContext("这是一个测试用的句子呢"),
      );

      const usage = doneEvent(events)?.message.usage;
      const contextUsage =
        totalTokens === undefined
          ? { state: "unavailable" }
          : { state: "available", promptTokens: promptCount, totalTokens };
      expect(usage).toMatchObject({
        input: expectedInput,
        output: expectedOutput,
        cacheRead,
        cacheWrite: 0,
        cacheTelemetry: { state: cacheRead ? "available" : "unavailable" },
        usageReport: { state: contextUsage.state },
        totalTokens: expectedInput + cacheRead + expectedOutput,
      });
      expect(usage?.contextUsage).toEqual(contextUsage);
    },
  );

  it("keeps the existing fallback estimate for ASCII-only usage", async () => {
    const events = await streamOllamaEvents(
      [chunk({ content: "Hello world" }), terminalChunk()],
      {},
      userContext("The quick brown fox jumps over the lazy dog"),
    );

    expect(doneEvent(events)?.message.usage).toMatchObject({ input: 11, output: 3 });
  });
});

const local = { provider: "ollama", baseUrl: "http://127.0.0.1:11434" };
const hiddenReasoning = {
  ...local,
  id: "mandatory-thinking",
  params: { think: false },
  reasoning: false,
};
type ThinkLevel = "off" | "high" | "max";
type ThinkValue = string | boolean | undefined;

describe("native Ollama reasoning", () => {
  it.each([
    ["explicit off", {}, "off", false],
    ["mapped effort", { thinkingLevelMap: { high: "true" } }, "high", true],
    ["omitted reasoning", {}, undefined, undefined],
    ["configured think", { params: { think: true } }, "off", true],
    ["configured thinking alias", { params: { thinking: "medium" } }, "off", "medium"],
    ["think over thinking", { params: { think: false, thinking: "medium" } }, "off", false],
    ["non-thinking model", { reasoning: false }, "off", false],
    [
      "unsupported configured thinking",
      { reasoning: false, params: { think: true } },
      "off",
      false,
    ],
    ["Cloud model thinking floor", { id: "glm-5.3:cloud" }, "off", "low"],
  ] as const)("serializes %s", async (_name, overrides, reasoning, expectedThink) => {
    const request = await successfulRequest(
      { ...STREAM_MODEL, id: "qwen3:4b", ...overrides },
      { maxTokens: 24, ...(reasoning === undefined ? {} : { reasoning }) },
    );
    expect(request.think).toBe(expectedThink);
    expect(request.options).toMatchObject({ num_predict: 24 });
    expect(request.options).not.toHaveProperty("think");
  });

  it.each([
    { field: "thinking", answer: "OK", reasoning: false, finish: "stop", terminal: "done" },
    { field: "reasoning", answer: "", reasoning: false, finish: "stop", terminal: "error" },
    { field: "thinking", answer: "", reasoning: false, finish: "length", terminal: "error" },
    { field: "reasoning", answer: "OK", reasoning: true, finish: "stop", terminal: "done" },
  ])("keeps $field private with reasoning=$reasoning and finish=$finish", async (testCase) => {
    const hidden = "synthetic private thought";
    const stream = await startMockStream(
      [
        chunk({ content: "", [testCase.field]: hidden }),
        chunk(
          { content: testCase.answer },
          { done: true, done_reason: testCase.finish, prompt_eval_count: 3, eval_count: 7 },
        ),
      ],
      {},
      realContext,
      { ...STREAM_MODEL, id: "qwen3:4b", reasoning: testCase.reasoning },
    );
    const events = await readEvents(stream);
    const result = await stream.result();
    expect(events.at(-1)?.type).toBe(testCase.terminal);
    expect(result.content.filter((block) => block.type === "text")).toEqual(
      testCase.answer ? [{ type: "text", text: testCase.answer }] : [],
    );
    expect(result.usage.output).toBe(7);
    if (testCase.reasoning) {
      expect(result.diagnostics).toBeUndefined();
      expect(result.content).toContainEqual({ type: "thinking", thinking: hidden });
    } else {
      expect(JSON.stringify(result)).not.toContain(hidden);
      expect(events.some((event) => event.type === "thinking_delta")).toBe(false);
      expect(result.diagnostics).toEqual([
        { type: "reasoning_suppressed", timestamp: expect.any(Number) },
      ]);
      if (testCase.terminal === "error") {
        expect(result.errorMessage).toContain("reasoning: true");
        expect(result.errorMessage).toContain("ollama/qwen3:4b");
      }
    }
  });
  it.each<[Partial<ProviderRuntimeModel>, ThinkLevel | undefined, ThinkValue]>([
    [{}, "off", "low"],
    [{ id: "glm-5.3-flash" }, "off", "low"],
    [{ ...local, id: "glm-5.3:cloud" }, "off", "low"],
    [{ params: { think: false } }, "off", "low"],
    [{ ...local, id: "qwen3:32b", params: { thinking: "medium" } }, "off", "medium"],
    [{ params: { think: false }, reasoning: false }, "high", "low"],
    [{ ...hiddenReasoning, thinkingLevelMap: { off: "true", high: "true" } }, "high", true],
    [{}, "high", "high"],
    [{ id: "glm-5.2" }, "off", false],
    [{ ...local, id: "glm-5.3:q4_K_M" }, "off", false],
    [{ params: { think: false } }, undefined, "low"],
    [{ ...hiddenReasoning, thinkingLevelMap: { off: "true" } }, undefined, true],
    [{ id: "glm-5.2", params: { think: false } }, undefined, false],
    [{}, undefined, undefined],
  ])("completion %j at %s sends %s", async (model, level, think) => {
    expect((await sentThinking(model, level)).think).toBe(think);
  });
});

it.each([
  [STREAM_MODEL.baseUrl, true],
  [STREAM_MODEL.baseUrl, false],
  ["http://127.0.0.1:11435", true],
  ["http://127.0.0.1:11435", false],
] as const)("vision auth at %s (explicit=%s)", async (baseUrl, authorization) => {
  const model = {
    ...STREAM_MODEL,
    headers: { "x-chat-key": "chat-only", "x-api-key": "provider-only" },
  };
  let readinessHeaders: HeadersInit | undefined;
  let resolveReadinessHeaders: (() => Promise<HeadersInit>) | undefined;
  const acquire = vi.fn<OllamaLocalService["acquire"]>(async (target) => {
    expect(target).not.toHaveProperty("headers");
    expect(target).not.toHaveProperty("resolveReadinessHeaders");
    readinessHeaders = await resolveReadinessHeaders?.();
    return { release: vi.fn() };
  });
  const resolveLegacyHeaders = vi.fn(async () => {
    if (baseUrl !== model.baseUrl) {
      throw new Error("Unused legacy image credential is unavailable");
    }
    return {
      ...(authorization ? { authorization: "Bearer vision-only" } : {}),
      "x-plain-image": "plain-image",
    };
  });
  const buildLocalServiceTarget = vi.fn(
    (
      target: Parameters<OllamaLocalService["acquire"]>[0],
      createHeaders: (headers?: Record<string, string>) => HeadersInit,
    ) => {
      resolveReadinessHeaders = async () => createHeaders(await resolveLegacyHeaders());
      return { ...target };
    },
  );
  const options = {
    apiKey: "chat-only",
    headers: model.headers,
    requestEndpoint: {
      baseUrl,
      headers: {
        ...(authorization ? { authorization: "Bearer vision-only" } : {}),
        "x-api-key": "vision-only",
        "x-plain-image": "plain-image",
      },
      originBoundHeaderNames: ["x-api-key"],
      buildLocalServiceTarget,
    },
  };
  await successfulRequest(
    model,
    options,
    realContext,
    createConfiguredOllamaStreamFn({
      model,
      providerBaseUrl: model.baseUrl,
      localService: { providerId: model.provider, acquire },
    }),
  );
  const request = fetchWithSsrFGuardMock.mock.calls[0]?.[0];
  const headers = new Headers(request.init.headers);
  expect(request.url).toBe(baseUrl + "/api/chat");
  expect(request.originBoundHeaderNames).toEqual(["x-api-key"]);
  expect(headers.get("authorization")).toBe(
    authorization ? "Bearer vision-only" : baseUrl === model.baseUrl ? "Bearer chat-only" : null,
  );
  expect(headers.get("x-api-key")).toBe("vision-only");
  expect(headers.get("x-plain-image")).toBe("plain-image");
  expect(headers.has("x-chat-key")).toBe(baseUrl === model.baseUrl);
  if (baseUrl === model.baseUrl) {
    expect(acquire).toHaveBeenCalledOnce();
    expect(buildLocalServiceTarget).toHaveBeenCalledOnce();
    expect(buildLocalServiceTarget).toHaveBeenCalledWith(
      { providerId: model.provider, baseUrl: model.baseUrl },
      expect.any(Function),
    );
    expect(acquire.mock.calls[0]?.[0]).toBe(buildLocalServiceTarget.mock.results[0]?.value);
    expect(acquire.mock.calls[0]?.[0]).toEqual({
      providerId: model.provider,
      baseUrl: model.baseUrl,
    });
    expect(readinessHeaders).toEqual({
      "Content-Type": "application/json",
      "x-chat-key": "chat-only",
      "x-api-key": "provider-only",
      "x-plain-image": "plain-image",
      ...(authorization
        ? { authorization: "Bearer vision-only" }
        : { Authorization: "Bearer chat-only" }),
    });
    expect(resolveLegacyHeaders).toHaveBeenCalledOnce();
  } else {
    expect(acquire).not.toHaveBeenCalled();
    expect(buildLocalServiceTarget).not.toHaveBeenCalled();
    expect(resolveLegacyHeaders).not.toHaveBeenCalled();
  }
});

async function sentThinking(
  overrides: Partial<ProviderRuntimeModel>,
  level?: ThinkLevel,
  providerBaseUrl?: string,
  reasoning?: ThinkLevel,
) {
  const model: ProviderRuntimeModel = {
    ...STREAM_MODEL,
    id: "glm-5.3",
    provider: "ollama-cloud",
    baseUrl: "https://ollama.com",
    contextWindow: 131072,
    ...overrides,
  };
  const native = createConfiguredOllamaStreamFn({ model, providerBaseUrl });
  const streamFn =
    level === undefined
      ? native
      : expectDefined(
          createConfiguredOllamaCompatStreamWrapper({
            provider: model.provider,
            modelId: model.id,
            model,
            thinkingLevel: level,
            config: providerBaseUrl
              ? createModelProviderConfig({
                  ollama: { baseUrl: providerBaseUrl, api: "ollama", models: [] },
                })
              : undefined,
            streamFn: native,
          }),
          "wrapped stream",
        );
  const body = await successfulRequest(model, { reasoning }, realContext, streamFn);
  expect(body.options).not.toHaveProperty("think");
  return { url: fetchWithSsrFGuardMock.mock.calls[0]?.[0].url, think: body.think };
}

it.each([
  ["off", "high", true],
  ["high", "off", false],
  ["high", undefined, true],
] as const)(
  "uses native request reasoning over %s when the call specifies %s",
  async (level, reasoning, expected) => {
    const model = {
      ...local,
      id: "qwen3:4b",
      thinkingLevelMap: { off: "false", high: "true" },
    };
    const result = await sentThinking(model, level, undefined, reasoning);
    expect(result.think).toBe(expected);
  },
);

describe.each(["runtime", "configured"] as const)("%s maximum thinking", (source) => {
  const cloud = "https://ollama.com";
  it.each<[string, string, string?, string?]>([
    [cloud, "max"],
    [cloud + "/v1/", "max"],
    [local.baseUrl, "max", cloud],
    [cloud, "high", local.baseUrl],
    [local.baseUrl, "high"],
    [cloud, "max", undefined, "glm-5.2:cloud"],
    [local.baseUrl, "high", undefined, "glm-5.2:cloud"],
    [cloud, "high", undefined, "qwen3:32b"],
    ["https://ollama.com.example.test", "high"],
  ])(
    "%s sends %s (provider %s; model %s)",
    async (baseUrl, think, providerBaseUrl, id = "glm-5.2") => {
      expect(
        await sentThinking(
          {
            id,
            provider: "ollama",
            baseUrl,
            ...(source === "configured" ? { params: { thinking: "max" } } : {}),
          },
          source === "runtime" ? "max" : "off",
          providerBaseUrl,
        ),
      ).toEqual({
        think,
        url: (providerBaseUrl ?? baseUrl.replace(/\/v1\/?$/, "")) + "/api/chat",
      });
    },
  );
});

const outputModel: ProviderRuntimeModel = {
  ...STREAM_MODEL,
  id: "local-model",
  provider: "custom-ollama",
  reasoning: false,
  contextWindow: 200_000,
};

describe("native Ollama output guards", () => {
  it.each<[string, Partial<ProviderRuntimeModel>, number | undefined, number]>([
    ["resolved model cap", { maxTokens: 3072 }, undefined, 3072],
    ["authored native cap", { params: { num_predict: 123 } }, undefined, 123],
    ["authored unlimited sentinel", { params: { num_predict: -1 } }, undefined, -1],
    ["runtime over authored defaults", { maxTokens: 3072, params: { num_predict: 123 } }, 55, 55],
    ["runtime above model metadata", { maxTokens: 3072 }, 4096, 4096],
  ])("sends %s as num_predict", async (_name, overrides, maxTokens, expected) => {
    const body = await successfulRequest({ ...outputModel, ...overrides }, { maxTokens });
    expect(fetchWithSsrFGuardMock.mock.calls[0]?.[0].url).toBe("http://127.0.0.1:11434/api/chat");
    expect(body).toMatchObject({ options: { num_predict: expected } });
  });

  it.each(["minimax-m3", "kimi-k3"])(
    "sends the local default for a bare %s catalog collision",
    async (id) => {
      const definition = buildOllamaModelDefinition(id);
      const body = await successfulRequest(
        { ...outputModel, id, maxTokens: definition.maxTokens },
        {},
      );
      expect(body).toMatchObject({ options: { num_predict: 16_384 } });
    },
  );

  it("replays preserved blocks and the repetition marker through the native request", async () => {
    const body = await successfulRequest(
      outputModel,
      {},
      {
        messages: [
          { role: "user", content: "start", timestamp: 1 },
          makeAgentAssistantMessage({
            api: outputModel.api,
            provider: outputModel.provider,
            model: outputModel.id,
            content: [
              { type: "text", text: "Earlier answer stays intact." },
              { type: "text", text: "[Repetitive output stopped]" },
            ],
            stopReason: "error",
            errorCode: "openclaw_repetitive_output",
            timestamp: 2,
          }),
          { role: "user", content: "next", timestamp: 3 },
        ],
      },
    );
    expect(body.messages).toEqual([
      { role: "user", content: "start" },
      { role: "assistant", content: "Earlier answer stays intact.[Repetitive output stopped]" },
      { role: "user", content: "next" },
    ]);
  });
});

describe("native Ollama held request status", () => {
  const notify = vi.fn();
  const start = (options: { signal?: AbortSignal } = {}, id = "qwen3:4b") =>
    createOllamaStreamFn(STREAM_MODEL.baseUrl)(
      { ...STREAM_MODEL, id, contextWindow: 32768 },
      { messages: [] },
      { onProviderWait: notify, ...options },
    );
  beforeEach(() => {
    vi.useFakeTimers();
    notify.mockReset();
  });

  it("uses honest fallback wording after HTTP acceptance and clears on the first record", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    fetchWithSsrFGuardMock.mockResolvedValue({
      finalUrl: "http://localhost:11434/api/chat",
      response: new Response(body),
      release: async () => {},
    });
    const stream = await start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notify.mock.calls).toEqual([["response"]]);
    const enqueue = (content: string, done: boolean) =>
      controller?.enqueue(
        new TextEncoder().encode(
          `${JSON.stringify({ message: { role: "assistant", content }, done })}\n`,
        ),
      );
    enqueue("ok", false);
    await vi.advanceTimersByTimeAsync(0);
    expect(notify.mock.calls).toEqual([["response"], [null]]);
    enqueue("", true);
    controller?.close();
    expect((await stream.result()).stopReason).toBe("stop");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "failure", "cloud"] as const)("settles a held %s request", async (ending) => {
    const cloud = ending === "cloud";
    const controller = new AbortController();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof fetchWithSsrFGuard>>>();
    fetchWithSsrFGuardMock.mockReturnValue(pending.promise);
    const stream = await start({ signal: controller.signal }, cloud ? "qwen3:cloud" : "qwen3:4b");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notify.mock.calls).toEqual(cloud ? [] : [["response"]]);
    if (ending === "cancel") {
      controller.abort();
      expect(notify.mock.calls).toEqual([["response"], [null]]);
    }
    pending.reject(new Error("request stopped"));
    expect((await stream.result()).stopReason).toBe(ending === "cancel" ? "aborted" : "error");
    expect(notify.mock.calls).toEqual(cloud ? [] : [["response"], [null]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

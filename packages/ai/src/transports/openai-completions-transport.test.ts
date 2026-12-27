import { describe, expect, it, onTestFinished, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import type { OpenAICompletionsOptions } from "../provider-options.js";
import { PROVIDER_CONTEXT_HANDOFF, PROVIDER_MODEL_INPUT } from "../provider-types.js";
import type { Context, Model, SimpleStreamOptions } from "../types.js";
import type { FirstStreamEventInternalOptions } from "../utils/stream-first-event-timeout.js";
import {
  collectStream,
  replyContext,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";
import { buildOpenAISdkRequestOptions } from "./openai-transport-params.js";

async function captureTransportRequest(
  model: Model<"openai-completions">,
  tools: Context["tools"] = [],
  options: SimpleStreamOptions & Pick<OpenAICompletionsOptions, "toolChoice"> = {},
  chunks = [makeCompletionsChunk({ content: "ok" }, "stop")],
) {
  const previousHost = getAiTransportHost();
  let captured: Request | undefined;
  configureAiTransportHost({
    ...previousHost,
    buildModelFetch: () => async (input, init) => {
      captured = new Request(input, init);
      return new Response(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    const stream = createOpenAICompletionsTransportStreamFn()(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }], tools },
      { apiKey: "test-key", ...options },
    );
    if (stream instanceof Promise) {
      throw new Error("OpenAI Chat transport must return its event stream synchronously");
    }
    const collected = await collectStream(stream);
    if (!captured) {
      throw new Error("Expected the transport to issue a request");
    }
    return { request: captured, ...collected };
  } finally {
    configureAiTransportHost(previousHost);
  }
}

describe("openai completions transport", () => {
  it.each([
    ["dashscope", "https://dashscope.aliyuncs.com/compatible-mode/v1", "max_tokens"],
    ["qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "max_tokens"],
    ["qwen", "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1", "max_tokens"],
    ["qwen", "https://workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", "max_tokens"],
    ["qwen", "https://coding-intl.dashscope.aliyuncs.com/v1", "max_completion_tokens"],
    ["qwen", "https://proxy.example/compatible-mode/v1", "max_completion_tokens"],
    [
      "qwen",
      "https://dashscope.aliyuncs.com.evil.example/compatible-mode/v1",
      "max_completion_tokens",
    ],
    ["openai", "https://api.openai.com/v1", "max_completion_tokens"],
  ] as const)("sends the output budget as %s at %s using %s", async (provider, baseUrl, field) => {
    const model = makeCompletionsModel({ provider, baseUrl, maxTokens: 1_234 });
    const { request, terminal } = await captureTransportRequest(model, [], { maxTokens: 1_234 });
    expect(terminal?.type).toBe("done");
    const body = await request.json();
    expect(body[field]).toBe(1_234);
    expect(body).not.toHaveProperty(
      field === "max_tokens" ? "max_completion_tokens" : "max_tokens",
    );
  });

  it("preserves an explicit output token field override on Model Studio", async () => {
    const overridden = await captureTransportRequest(
      makeCompletionsModel({
        provider: "dashscope",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        compat: { maxTokensField: "max_completion_tokens" },
      }),
      [],
      { maxTokens: 1_234 },
    );
    const overriddenBody = await overridden.request.json();
    expect(overriddenBody.max_completion_tokens).toBe(1_234);
    expect(overriddenBody).not.toHaveProperty("max_tokens");
  });

  it.each([
    { field: "reasoning", answer: "OK", reasoning: false, finish: "stop", terminal: "done" },
    { field: "reasoning_content", answer: "", reasoning: false, finish: "stop", terminal: "error" },
    { field: "reasoning_text", answer: "", reasoning: false, finish: "length", terminal: "error" },
    { field: "reasoning", answer: "OK", reasoning: true, finish: "stop", terminal: "done" },
  ])(
    "diagnoses suppressed $field with reasoning=$reasoning and finish=$finish",
    async (testCase) => {
      const hidden = "synthetic private thought";
      const { events, text, terminal, result } = await captureTransportRequest(
        makeCompletionsModel({
          provider: "local",
          id: "qwen3:4b",
          baseUrl: "http://127.0.0.1:11434/v1",
          reasoning: testCase.reasoning,
        }),
        [],
        {},
        [
          makeCompletionsChunk({ [testCase.field]: hidden }),
          makeCompletionsChunk({ content: testCase.answer }, testCase.finish),
        ],
      );
      expect(terminal?.type).toBe(testCase.terminal);
      expect(text).toBe(testCase.answer);
      if (testCase.reasoning) {
        expect(result.diagnostics).toBeUndefined();
        expect(events.some((event) => event.type === "thinking_delta")).toBe(true);
      } else {
        expect(JSON.stringify(result)).not.toContain(hidden);
        expect(events.some((event) => event.type === "thinking_delta")).toBe(false);
        expect(result.diagnostics).toEqual([
          { type: "reasoning_suppressed", timestamp: expect.any(Number) },
        ]);
        if (testCase.terminal === "error") {
          expect(result.errorMessage).toContain("reasoning: true");
          expect(result.errorMessage).toContain("local/qwen3:4b");
          expect(result.errorCode).toBe(
            testCase.finish === "stop" ? "reasoning_disabled" : undefined,
          );
        }
      }
    },
  );

  it.each([
    ["official OpenAI", "https://api.openai.com/v1", true],
    ["OpenAI-compatible proxy", "https://proxy.example.com/v1", false],
  ] as const)("routes %s reasoning tool turns", async (_endpoint, baseUrl, native) => {
    const { request } = await captureTransportRequest(
      makeCompletionsModel({ id: "gpt-5.6-sol", provider: "openai-api", baseUrl }),
      [{ name: "read", description: "", parameters: {} }],
      { toolChoice: { type: "function", function: { name: "read" } } },
    );
    const body = await request.json();
    expect(new URL(request.url).pathname).toBe(native ? "/v1/responses" : "/v1/chat/completions");
    expect(body.tool_choice).toEqual(
      native
        ? { type: "function", name: "read" }
        : { type: "function", function: { name: "read" } },
    );
    expect(body.reasoning?.effort).toBe(native ? "high" : undefined);
  });

  it.each([true, false])(
    "routes reasoning tools by retained audio, not audio capability (%s)",
    async (retained) => {
      const model = makeCompletionsModel({ provider: "openai", reasoning: true });
      const tools = [{ name: "lookup", description: "Look up", parameters: {} }];
      let handoffs = 0;
      const options = {
        toolChoice: { type: "function", function: { name: "lookup" } },
        [PROVIDER_MODEL_INPUT]: ["text", "audio"],
        [PROVIDER_CONTEXT_HANDOFF]: async () => {
          handoffs++;
          return {
            tools,
            messages: [
              {
                role: "user",
                timestamp: 0,
                content: retained
                  ? [{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]
                  : "prior",
              },
              { role: "user", timestamp: 1, content: "hello" },
            ],
          };
        },
      } satisfies OpenAICompletionsOptions;
      const { request } = await captureTransportRequest(model, tools, options);
      expect(handoffs).toBe(1);
      expect(new URL(request.url).pathname).toBe(
        retained ? "/v1/chat/completions" : "/v1/responses",
      );
      const body = await request.json();
      if (retained) {
        expect(body.messages[0].content).toEqual([
          { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
        ]);
      } else {
        expect(body.tool_choice).toEqual({ type: "function", name: "lookup" });
        expect(body.reasoning.effort).toBe("high");
        expect(JSON.stringify(body.input)).toContain("prior");
      }
    },
  );

  it("passes provider request timeouts to OpenAI SDK per-request options", () => {
    const signal = new AbortController().signal;
    const model = {
      ...makeCompletionsModel(),
      requestTimeoutMs: 900_000.7,
    } satisfies Model<"openai-completions"> & { requestTimeoutMs: number };

    expect(buildOpenAISdkRequestOptions(model, signal)).toEqual({
      signal,
      timeout: 900_000,
      maxRetries: 0,
    });
    const invalid = { ...model, requestTimeoutMs: -1 };
    expect(buildOpenAISdkRequestOptions(invalid, undefined)).toBeUndefined();
  });
  it.each([
    {
      name: "configured SDK timeout",
      callTimeout: undefined,
      model: { id: "mlx-community/Qwen3-30B-A3B-6bit", provider: "mlx", requestTimeoutMs: 900_000 },
      context: replyContext("Reply OK"),
      expected: {
        timeout: "900",
        model: "mlx-community/Qwen3-30B-A3B-6bit",
        roles: ["system", "user"],
      },
    },
    {
      name: "generic endpoints without the ModelStudio turn guard",
      callTimeout: undefined,
      model: { provider: "custom-openai-compatible" },
      context: { systemPrompt: "runtime-only system prompt", messages: [], tools: [] },
      expected: { timeout: "800", roles: ["system"] },
    },
    {
      name: "per-call SDK timeout",
      callTimeout: 700_000,
      model: { provider: "mlx", requestTimeoutMs: 900_000 },
      context: replyContext("Reply OK"),
      expected: { timeout: "700" },
    },
  ])("streams loopback requests with $name", async ({ model, context, expected, callTimeout }) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", '{"ai.openai-sdk-request":800000}');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    let captured: { path?: string; timeout?: string; model?: string; roles?: string[] } = {};
    await withServer(
      (req, res, body) => {
        const parsed = JSON.parse(body) as {
          model?: string;
          messages?: Array<{ role?: string }>;
        };
        captured = {
          path: req.url,
          timeout: Array.isArray(req.headers["x-stainless-timeout"])
            ? req.headers["x-stainless-timeout"][0]
            : req.headers["x-stainless-timeout"],
          model: parsed.model,
          roles: parsed.messages?.map((message) => message.role ?? ""),
        };
        startSse(res, true);
        writeSse(res, makeCompletionsChunk({ role: "assistant", content: "OK" }));
        writeSse(res, makeCompletionsChunk({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
      },
      async (baseUrl) => {
        const stream = createOpenAICompletionsTransportStreamFn()(
          { ...makeCompletionsModel({ baseUrl, reasoning: false }), ...model },
          context,
          { apiKey: "test-key", timeoutMs: callTimeout },
        );
        const { text, terminal } = await collectStream(stream);
        expect(captured).toMatchObject({
          path: "/v1/chat/completions",
          ...expected,
        });
        expect(terminal).toMatchObject({ type: "done", reason: "stop" });
        expect(text).toBe("OK");
      },
    );
  });

  it("refuses ModelStudio chat streams with no user or assistant payload turns", async () => {
    const model = makeCompletionsModel({
      id: "qwen-coder-plus",
      provider: "qwen",
      baseUrl: "https://modelstudio.example/v1",
      reasoning: false,
    });
    const stream = createOpenAICompletionsTransportStreamFn()(
      model,
      { systemPrompt: "runtime-only system prompt", messages: [], tools: [] },
      { apiKey: "test-key" },
    );

    const { terminal } = await collectStream(stream);
    const errorPayload = terminal?.type === "error" ? terminal.error : undefined;

    expect(errorPayload).toMatchObject({ stopReason: "error" });
    expect(String(errorPayload?.errorMessage)).toContain(
      "contains no non-empty user or assistant messages",
    );
    expect(String(errorPayload?.errorMessage)).toContain("system/tool-only request");
  });

  it("fails OpenAI completions streams when headers arrive but no first event follows", async () => {
    const previousHost = getAiTransportHost();
    const responseReady = Promise.withResolvers<void>();
    const requestAborted = vi.fn();
    let closeBody: (() => void) | undefined;
    configureAiTransportHost({
      ...previousHost,
      buildModelFetch: () => async (_input, init) => {
        init?.signal?.addEventListener("abort", requestAborted, { once: true });
        return new Response(
          new ReadableStream({
            start(controller) {
              closeBody = () => controller.close();
            },
            cancel() {
              closeBody = undefined;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    vi.useFakeTimers();
    try {
      const onFirstEventTimeout = vi.fn();
      const options: SimpleStreamOptions & FirstStreamEventInternalOptions = {
        apiKey: "test-key",
        firstEventTimeoutMs: 5,
        onFirstEventTimeout,
        onResponse: () => responseReady.resolve(),
      };
      const stream = createOpenAICompletionsTransportStreamFn()(
        makeCompletionsModel(),
        { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
        options,
      );
      if (stream instanceof Promise) {
        throw new Error("OpenAI Chat transport must return its event stream synchronously");
      }

      await responseReady.promise;
      await vi.advanceTimersByTimeAsync(5);
      const result = await stream.result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toMatch(
        /did not deliver a first SSE event within 5ms after streaming headers/,
      );
      expect(requestAborted).toHaveBeenCalledTimes(1);
      expect(onFirstEventTimeout).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    } finally {
      closeBody?.();
      configureAiTransportHost(previousHost);
      vi.useRealTimers();
    }
  });

  it("moves Azure OpenAI completions api-version headers into query params", async () => {
    const { request } = await captureTransportRequest(
      makeCompletionsModel({
        id: "gpt-4o-mini",
        provider: "azure-custom",
        baseUrl: "https://example.openai.azure.com/openai/deployments/gpt-4o-mini?existing=1",
        headers: { "api-key": "azure-key", "api-version": "2024-10-21", "X-Tenant": "acme" },
        reasoning: false,
      }),
    );
    const url = new URL(request.url);

    expect(url.origin + url.pathname).toBe(
      "https://example.openai.azure.com/openai/deployments/gpt-4o-mini/chat/completions",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      existing: "1",
      "api-version": "2024-10-21",
    });
    expect(request.headers.get("api-key")).toBe("azure-key");
    expect(request.headers.get("x-tenant")).toBe("acme");
    expect(request.headers.has("api-version")).toBe(false);
  });
});

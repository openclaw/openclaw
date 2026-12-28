import { getEventListeners } from "node:events";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
// Prepare worker-backed SDK fixtures before the timed first-stream lifecycle cases.
import "openclaw/plugin-sdk/provider-transport-runtime";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import { buildGoogleProvider } from "./provider-registration.js";
import { createGoogleVertexTransportStreamFn } from "./transport-stream.js";

const { guardedFetch, beforeConsume } = vi.hoisted(() => ({
  guardedFetch: vi.fn(),
  beforeConsume: vi.fn<() => void>(),
}));
vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (importOriginal) => {
  const runtime =
    await importOriginal<typeof import("openclaw/plugin-sdk/provider-transport-runtime")>();
  return {
    ...runtime,
    buildGuardedModelFetch: () => guardedFetch,
    consumeGoogleGenerateContentStream(
      params: Parameters<typeof runtime.consumeGoogleGenerateContentStream>[0],
    ) {
      beforeConsume();
      return runtime.consumeGoogleGenerateContentStream(params);
    },
  };
});

const terminal = {
  candidates: [{ content: { parts: [{ text: "complete" }] }, finishReason: "STOP" }],
};
const completedResponse = { stopReason: "stop", content: [{ type: "text", text: "complete" }] };
const quotaError = {
  error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Request denied" },
};
const encodeEvent = (event: unknown) =>
  `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`;
function response(events: readonly unknown[], cancel = vi.fn(), open = false) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(events.map(encodeEvent).join("")));
      if (!open) {
        controller.close();
      }
    },
    cancel,
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
async function startStream(signal: AbortSignal, id = "gemini-2.5-pro", hook?: () => Promise<void>) {
  const model = makeProviderModel("google-generative-ai", "google", id, {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  });
  const streamFn = buildGoogleProvider().createStreamFn?.({
    provider: model.provider,
    modelId: model.id,
    model,
  });
  assert(streamFn, "Google registration must provide its stream");
  const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };
  return streamFn(model, context, { apiKey: "fixture-key-1", signal, onPayload: hook });
}
async function advanceResponse(ms: number, id: string, expected: object = completedResponse) {
  const controller = new AbortController();
  const completed = vi.fn();
  const pending = (await startStream(controller.signal, id)).result().then(completed);
  await vi.advanceTimersByTimeAsync(ms);
  const result = completed.mock.calls[0]?.[0];
  controller.abort();
  await pending;
  expect(result).toMatchObject(expected);
}

describe("Google stream lifecycle", () => {
  beforeEach(() => {
    guardedFetch.mockReset();
    beforeConsume.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each(["google-generative-ai", "google-vertex"] as const)(
    "leaves a temporary %s failure to the configured retry budget",
    async (api) => {
      const vertex = api === "google-vertex";
      vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
      vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
      guardedFetch.mockImplementation(async () =>
        Response.json(
          { error: { code: 503, status: "UNAVAILABLE", message: "Service unavailable" } },
          { status: 503, headers: vertex ? { "retry-after-ms": "2000" } : { "retry-after": "0" } },
        ),
      );
      const model = makeProviderModel(
        api,
        vertex ? "google-vertex" : "google",
        "gemini-2.5-flash",
        {
          baseUrl: vertex
            ? "https://{location}-aiplatform.googleapis.com"
            : "https://generativelanguage.googleapis.com/v1beta",
        },
      );
      const stream = buildGoogleProvider().createStreamFn?.({
        model,
        modelId: model.id,
        provider: model.provider,
      });
      assert(stream);
      const options = { apiKey: "fixture-key", openclawProviderRetryManaged: true };
      const result = await (
        await stream(
          model,
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          options,
        )
      ).result();
      expect(result.stopReason).toBe("error");
      if (vertex) {
        expect(result.retryAfterMs).toBe(2000);
      }
      expect(guardedFetch).toHaveBeenCalledOnce();
    },
  );

  it.each<[string, readonly unknown[], object]>([
    [
      "terminal marker",
      [
        { responseId: "fixture-response", usageMetadata: { promptTokenCount: 10 } },
        terminal,
        "[DONE]",
        quotaError,
      ],
      { ...completedResponse, responseId: "fixture-response", usage: { input: 10 } },
    ],
    [
      "blocked prompt",
      [{ promptFeedback: { blockReason: "SAFETY" } }],
      { stopReason: "error", errorCode: "SAFETY" },
    ],
  ])("releases the open body after %s", async (_name, events, expected) => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    guardedFetch.mockResolvedValueOnce(response(events, cancel, true));
    await advanceResponse(1, "gemini-3.1-pro-preview", expected);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("releases the prefetched SSE reader when aborted before reduction", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const reply = response([terminal], cancel, true);
    guardedFetch.mockResolvedValueOnce(reply);
    let lockedAtHandoff = false;
    beforeConsume.mockImplementationOnce(() => {
      lockedAtHandoff = reply.body?.locked === true;
      controller.abort();
    });
    const stream = await startStream(controller.signal);
    const events: string[] = [];
    for await (const event of stream) {
      events.push(event.type);
    }
    expect(guardedFetch).toHaveBeenCalledOnce();
    expect(lockedAtHandoff).toBe(true);
    expect(events).toEqual(["error"]);
    expect(await stream.result()).toMatchObject({ stopReason: "aborted", content: [] });
    expect(cancel).toHaveBeenCalledOnce();
    expect(reply.body?.locked).toBe(false);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("aborts before dispatch while the payload hook is pending", async () => {
    const controller = new AbortController();
    const stream = await startStream(controller.signal, undefined, () => {
      queueMicrotask(() => controller.abort());
      return Promise.withResolvers<undefined>().promise;
    });
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "aborted" });
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it.each([{ text: "partial" }, { functionCall: { name: "lookup", args: { id: 1 } } }])(
    "never reopens after output %j",
    async (part) => {
      vi.stubEnv("GEMINI_API_KEYS", "fixture-key-2");
      guardedFetch
        .mockResolvedValueOnce(
          response([{ candidates: [{ content: { parts: [part] } }] }, quotaError]),
        )
        .mockResolvedValueOnce(response([terminal]));
      const stream = await startStream(new AbortController().signal);
      const result = await stream.result();
      expect(result.stopReason).toBe("error");
      expect(result.content[0]?.type).toBe("text" in part ? "text" : "toolCall");
      expect(guardedFetch).toHaveBeenCalledOnce();
    },
  );
  it("rotates keys on the first provider frame's quota status", async () => {
    vi.stubEnv("OPENCLAW_LIVE_GEMINI_KEY", "");
    vi.stubEnv("GEMINI_API_KEYS", "fixture-key-2");
    guardedFetch
      .mockResolvedValueOnce(response([quotaError]))
      .mockResolvedValueOnce(response([terminal, "[DONE]"]));
    const stream = await startStream(new AbortController().signal);
    expect(await stream.result()).toMatchObject(completedResponse);
    expect(
      guardedFetch.mock.calls.map(([, init]) => new Headers(init.headers).get("x-goog-api-key")),
    ).toEqual(["fixture-key-1", "fixture-key-2"]);
    expect(guardedFetch.mock.calls[1]?.[1].body).toBe(guardedFetch.mock.calls[0]?.[1].body);
  });

  it.each([
    { wait: "20s", expected: 20000, short: false },
    { wait: "1s", expected: 5000, short: true },
    { wait: "9007199254740992s", expected: null, short: false },
  ])("preserves the longer Vertex wait ($wait)", async ({ wait, expected, short }) => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
    const detail = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: wait };
    guardedFetch.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            ...quotaError.error,
            message: short ? "busy" : "busy ".repeat(140),
            details: [detail],
          },
        },
        { status: 429, headers: short ? { "retry-after": "5" } : undefined },
      ),
    );
    const model = makeProviderModel("google-vertex", "google-vertex", "gemini-2.5-flash", {
      baseUrl: "https://{location}-aiplatform.googleapis.com",
    });
    const stream = createGoogleVertexTransportStreamFn();
    const options = { apiKey: "fixture-key", openclawProviderRetryManaged: true };
    const result = await (
      await stream(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] }, options)
    ).result();
    expect(result.stopReason).toBe("error");
    if (!short) {
      expect(result.errorBody).not.toContain("retryDelay");
    }
    expect(result.retryAfterMs).toBe(expected);
    expect(guardedFetch).toHaveBeenCalledOnce();
  });

  it.each(["slow", "silent"])(
    "leaves a %s Gemini 3 stream to the caller's watchdog under a configured budget",
    async (mode) => {
      vi.useFakeTimers();
      vi.stubEnv("OPENCLAW_GOOGLE_GEMINI_FIRST_RESPONSE_RETRY_MS", "45000");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (mode === "slow") {
            setTimeout(() => {
              controller.enqueue(
                new TextEncoder().encode(encodeEvent(terminal) + encodeEvent("[DONE]")),
              );
              controller.close();
            }, 50_000);
          }
        },
      });
      guardedFetch.mockResolvedValueOnce(
        new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
      const model = makeProviderModel("google-generative-ai", "google", "gemini-3.1-pro-preview", {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      });
      const stream = buildGoogleProvider().createStreamFn?.({
        provider: model.provider,
        model,
        modelId: model.id,
      });
      assert(stream);
      const controller = new AbortController();
      const options = {
        apiKey: "fixture-key",
        signal: controller.signal,
        openclawProviderRetryManaged: true,
      };
      const pending = (
        await stream(
          model,
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          options,
        )
      ).result();
      const completed = vi.fn();
      void pending.then(completed);
      await vi.advanceTimersByTimeAsync(46_000);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(14_000);
      if (mode === "silent") {
        expect(completed).not.toHaveBeenCalled();
        controller.abort(new Error("LLM idle timeout"));
        expect((await pending).stopReason).toBe("aborted");
      } else {
        expect(await pending).toMatchObject(completedResponse);
      }
      expect(guardedFetch).toHaveBeenCalledOnce();
    },
  );

  it("keeps the deadline while only metadata and empty content arrive", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_GOOGLE_GEMINI_FIRST_RESPONSE_RETRY_MS", "10");
    const cancel = vi.fn();
    const emptyFrames = [
      { usageMetadata: { promptTokenCount: 10 } },
      { candidates: [{ finishReason: "" }] },
      { candidates: [{ finishReason: "FINISH_REASON_UNSPECIFIED" }] },
      { candidates: [{ content: { parts: [{ text: "" }] } }] },
    ];
    guardedFetch
      .mockResolvedValueOnce(response(emptyFrames, cancel, true))
      .mockResolvedValueOnce(response([terminal, "[DONE]"]));
    await advanceResponse(11, "gemini-3.1-pro-preview");
    expect(cancel).toHaveBeenCalledOnce();
    expect(
      JSON.parse(guardedFetch.mock.calls[1]?.[1].body).generationConfig.thinkingConfig,
    ).toEqual({ thinkingLevel: "LOW" });
  });
});

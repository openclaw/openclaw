import type { Model, ProviderCallStreamOptions } from "openclaw/plugin-sdk/llm";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import { buildGoogleProvider } from "./provider-registration.js";
import { finalizeGoogleContinuationRequest } from "./transport-continuation.js";
import type { GoogleContinuationOptions } from "./transport-stream-types.js";

const { guardedFetch } = vi.hoisted(() => ({ guardedFetch: vi.fn() }));
vi.mock("openclaw/plugin-sdk/provider-transport-runtime", async (importOriginal) => ({
  ...(await importOriginal()),
  buildGuardedModelFetch: () => guardedFetch,
}));

const token = "synthetic-owned-google-continuation";
const continued = {
  candidates: [
    {
      finishReason: "CONTINUATION",
      continuationToken: token,
      content: { parts: [{ text: "first" }] },
    },
  ],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 },
};
const stopped = {
  candidates: [{ finishReason: "STOP", content: { parts: [{ text: "second" }] } }],
};
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const response = (wire = frame(continued)) =>
  new Response(wire, { headers: { "content-type": "text/event-stream" } });
const model = makeProviderModel("google-generative-ai", "clawrouter", "gemini-3.5-flash", {
  baseUrl: "https://router.example/v1/native/google-gemini/v1beta",
});
const context = {
  messages: [{ role: "user" as const, content: "Synthetic original request", timestamp: 0 }],
};
type Options = ProviderCallStreamOptions & GoogleContinuationOptions;
const options: Options = {
  apiKey: "synthetic-proxy-key",
  headers: { Authorization: "Bearer synthetic-proxy-key" },
  sessionId: "synthetic-session",
  authProfileId: "synthetic-profile",
  maxTokens: 100,
};

async function start(
  overrides: Options = {},
  selected: Model = model,
  messages = context.messages,
) {
  const streamFn = buildGoogleProvider().createStreamFn?.({
    provider: selected.provider,
    modelId: selected.id,
    model: selected,
  });
  assert(streamFn);
  return streamFn(selected, { messages }, { ...options, ...overrides });
}
async function initial(continuationToken = token) {
  guardedFetch.mockResolvedValueOnce(
    response(
      frame({
        ...continued,
        candidates: [{ ...continued.candidates[0], continuationToken }],
      }),
    ),
  );
  const result = await (await start()).result();
  assert(result.providerReplay, result.errorMessage);
  return result.providerReplay;
}
afterEach(() => {
  guardedFetch.mockReset();
  vi.unstubAllEnvs();
});

describe("actual routed Google continuation transport", () => {
  const invalidTokens = [
    { name: "empty", value: "" },
    { name: "oversized", value: "x".repeat(16 * 1024 + 1) },
    { name: "leading space", value: " token" },
    { name: "trailing newline", value: "token\n" },
    { name: "internal ASCII space", value: "to ken" },
    { name: "internal Unicode space", value: "to\u2003ken" },
    { name: "punctuation", value: "token.value" },
    { name: "interior padding", value: "to=ken" },
    { name: "excess padding", value: "token===" },
    { name: "padding only", value: "=" },
  ];

  it.each([
    { name: "opaque base64", value: "opaque+token/42" },
    { name: "opaque base64url", value: token },
    { name: "one trailing padding", value: "opaque_token=" },
    { name: "two trailing padding", value: "opaque/token==" },
    { name: "16 KiB boundary", value: "x".repeat(16 * 1024) },
  ])("keeps each hop explicit with $name and the proxy credential", async ({ value }) => {
    vi.stubEnv("GEMINI_API_KEYS", "synthetic-unused-vendor-key");
    const receipt = await initial(value);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(receipt.id).toBe(value);
    const firstCall = guardedFetch.mock.calls[0];
    assert(firstCall);
    const original: unknown = await new Request(firstCall[0], firstCall[1]).json();
    assert(original && typeof original === "object" && !Array.isArray(original));
    guardedFetch.mockResolvedValueOnce(response(frame(stopped)));
    const result = await (
      await start({
        googleContinuation: receipt,
        headers: { ...options.headers, "X-Request-ID": "second-hop" },
      })
    ).result();
    expect(result.stopReason).toBe("stop");
    expect(result.providerReplay).toBeUndefined();
    expect(guardedFetch).toHaveBeenCalledTimes(2);
    const nextCall = guardedFetch.mock.calls[1];
    assert(nextCall);
    const [url, request] = nextCall;
    expect(url).toBe(
      "https://router.example/v1/native/google-gemini/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse",
    );
    expect(await new Request(url, request).json()).toEqual({
      ...original,
      continuationToken: value,
    });
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer synthetic-proxy-key");
    expect(new Headers(request.headers).get("x-goog-api-key")).toBe("synthetic-proxy-key");
  });

  it.each([
    { name: "credential", options: { apiKey: "synthetic-other-key" } },
    {
      name: "principal header",
      options: { headers: { Authorization: "Bearer synthetic-other-principal" } },
    },
    { name: "profile", options: { authProfileId: "other-profile" } },
    { name: "session", options: { sessionId: "other-session" } },
    { name: "generation settings", options: { maxTokens: 99 } },
    { name: "model", model: { ...model, id: "gemini-embedding-001" } },
    {
      name: "origin",
      model: { ...model, baseUrl: "https://other.example/v1/native/google-gemini/v1beta" },
    },
    {
      name: "input",
      messages: [{ role: "user" as const, timestamp: 0, content: "Changed request" }],
    },
  ])("rejects changed $name before another dispatch", async (change) => {
    const receipt = await initial();
    const result = await (
      await start({ googleContinuation: receipt, ...change.options }, change.model, change.messages)
    ).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("original request and caller credential");
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it("withholds replay evidence until real HTTP EOF, including after a DONE marker", async () => {
    const waiting = Promise.withResolvers<void>();
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    let sent = false;
    guardedFetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              body = controller;
              if (!sent) {
                sent = true;
                controller.enqueue(new TextEncoder().encode(frame(continued) + "data: [DONE]\n\n"));
              } else {
                waiting.resolve();
              }
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
    const stream = await start();
    const result = stream.result();
    const phase = await Promise.race([
      waiting.promise.then(() => "awaiting HTTP EOF"),
      result.then(() => "ended early"),
    ]);
    if (phase === "awaiting HTTP EOF") {
      body?.close();
    }
    expect(phase).toBe("awaiting HTTP EOF");
    expect((await result).providerReplay?.id).toBe(token);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["partial frame", frame(continued) + "data: {"],
    ["error event", "event: error\n" + frame(continued)],
    [
      "late error",
      frame(continued) + frame({ error: { code: 503, message: "Synthetic unavailable" } }),
    ],
    [
      "error after DONE",
      frame(continued) +
        "data: [DONE]\n\n" +
        frame({ error: { code: 503, message: "Synthetic unavailable" } }),
    ],
    ["oversized frame", frame(continued) + frame({ padding: "x".repeat(2 * 1024 * 1024) })],
  ])("keeps %s uncertain without a replay or fallback", async (_, wire) => {
    guardedFetch.mockResolvedValueOnce(response(wire));
    const result = await (await start()).result();
    expect(result.stopReason).toBe("error");
    expect(result.providerReplay).toBeUndefined();
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it("does not publish a token from a canceled response", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    guardedFetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(body) {
            body.enqueue(new TextEncoder().encode(frame(continued)));
          },
          cancel,
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
    const stream = await start({ signal: controller.signal });
    for await (const event of stream) {
      if (event.type === "text_delta") {
        controller.abort();
      }
    }
    expect((await stream.result()).providerReplay).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
    expect(guardedFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["continuationToken", "continuation_token"])(
    "rejects raw %s payload injection",
    async (key) => {
      const result = await (
        await start({ onPayload: (payload) => ({ ...(payload as object), [key]: token }) })
      ).result();
      expect(result.errorMessage).toContain("completed response receipt");
      expect(guardedFetch).not.toHaveBeenCalled();
    },
  );

  it.each(invalidTokens)(
    "does not retain an invalid continuation token: $name",
    async ({ value }) => {
      guardedFetch.mockResolvedValueOnce(
        response(
          frame({
            candidates: [{ finishReason: "CONTINUATION", continuationToken: value }],
          }),
        ),
      );
      expect((await (await start()).result()).providerReplay).toBeUndefined();
      expect(guardedFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(invalidTokens)(
    "rejects an invalid continuation token before another dispatch: $name",
    async ({ value }) => {
      const receipt = await initial();
      guardedFetch.mockResolvedValueOnce(response(frame(stopped)));
      const result = await (
        await start({ googleContinuation: { ...receipt, id: value } })
      ).result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("original request and caller credential");
      expect(guardedFetch).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves direct Google terminal-marker behavior without a routed replay receipt", async () => {
    guardedFetch.mockResolvedValueOnce(response(frame(continued) + "data: [DONE]\n\ndata: {"));
    const result = await (
      await start(
        {},
        {
          ...model,
          provider: "google",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        },
      )
    ).result();
    expect(result.stopReason).toBe("length");
    expect(result.providerReplay).toBeUndefined();
  });

  it("checks exact continuation wire size without double-serializing the payload", () => {
    const payload = { contents: [{ parts: [{ text: "hello" }] }] };
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      const finalized = finalizeGoogleContinuationRequest(payload, {
        model,
        url: "https://router.example/v1/native/google-gemini/v1beta",
        headers: { Authorization: "Bearer synthetic-proxy-key" },
      });
      const payloadCalls = stringifySpy.mock.calls.filter(([arg]) => arg === payload);
      const requestCalls = stringifySpy.mock.calls.filter(([arg]) => arg === finalized.request);
      expect(payloadCalls).toHaveLength(1);
      expect(requestCalls).toHaveLength(0);
    } finally {
      stringifySpy.mockRestore();
    }

    const emptyPayload = {};
    const emptyBase = finalizeGoogleContinuationRequest(emptyPayload, {
      model,
      url: "https://router.example/v1/native/google-gemini/v1beta",
      headers: { Authorization: "Bearer synthetic-proxy-key" },
    });
    expect(emptyBase.request).toEqual({});

    const nearLimitPayload = { text: "a".repeat(20_000_000 - 15) };
    expect(Buffer.byteLength(JSON.stringify(nearLimitPayload), "utf8")).toBeLessThan(20_000_000);
    expect(() =>
      finalizeGoogleContinuationRequest(nearLimitPayload, {
        model,
        url: "https://router.example/v1/native/google-gemini/v1beta",
        headers: { Authorization: "Bearer synthetic-proxy-key" },
      }),
    ).not.toThrow();
    const overLimitPayload = { text: "a".repeat(20_000_000 - 10) };
    expect(() =>
      finalizeGoogleContinuationRequest(overLimitPayload, {
        model,
        url: "https://router.example/v1/native/google-gemini/v1beta",
        headers: { Authorization: "Bearer synthetic-proxy-key" },
      }),
    ).toThrow(/must be smaller than 20000000 bytes/);
  });
});

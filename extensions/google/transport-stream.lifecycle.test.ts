import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import "openclaw/plugin-sdk/provider-transport-runtime";
import {
  resolveHttpResponseRetryAdvice,
  resolveHttpResponseRetryFloorSeconds,
} from "openclaw/plugin-sdk/retry-runtime";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import { resetGoogleVertexAdcState } from "./google-oauth.test-support.js";
import { GOOGLE_GEMINI_PROVIDER_HOOKS } from "./provider-hooks.js";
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

it("exposes only the SDK retry advice fields for a selected attempt", () => {
  expect(
    resolveHttpResponseRetryAdvice({
      status: 503,
      headers: { "retry-after": "2" },
      bodyText: JSON.stringify({ attempts: [{ error: { code: "service_unavailable" } }] }),
    }),
  ).toEqual({ floorSeconds: 2, parameterRejected: false });
});

it("preserves the shipped floor helper alongside the bundled retry decision", () => {
  const input = {
    status: 503,
    headers: { "retry-after": "2" },
    bodyText: JSON.stringify({
      error: {
        message: 'Invalid value for mode: "Retry after 75s"',
        param: "mode",
      },
    }),
  };
  expect(resolveHttpResponseRetryFloorSeconds(input)).toBe(75);
  expect(resolveHttpResponseRetryAdvice(input).floorSeconds).toBe(2);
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
    { wait: "20s", expected: 20000 },
    { wait: "9007199254740992s", expected: null },
  ])("preserves Vertex RetryInfo after a long message ($wait)", async ({ wait, expected }) => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
    const detail = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: wait };
    guardedFetch.mockResolvedValueOnce(
      Response.json(
        {
          error: { ...quotaError.error, message: "busy ".repeat(140), details: [detail] },
        },
        { status: 429 },
      ),
    );
    const model = makeProviderModel("google-vertex", "google-vertex", "gemini-2.5-flash", {
      baseUrl: "https://{location}-aiplatform.googleapis.com",
    });
    const stream = createGoogleVertexTransportStreamFn();
    const result = await (
      await stream(
        model,
        { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
        { apiKey: "fixture-key", openclawProviderRetryManaged: true },
      )
    ).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorBody).not.toContain("retryDelay");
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

describe("Google Vertex pre-stream retry and effective-ADC 401 recovery", () => {
  const tempDirs: string[] = [];

  async function makeAuthorizedUserAdcEnv(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-vertex-reliability-"));
    tempDirs.push(dir);
    const adcPath = path.join(dir, "application_default_credentials.json");
    await writeFile(
      adcPath,
      JSON.stringify({
        type: "authorized_user",
        client_id: "test-client",
        client_secret: "test-secret",
        refresh_token: "test-refresh",
      }),
      "utf8",
    );
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", adcPath);
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "vertex-project");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
    vi.stubEnv("GOOGLE_CLOUD_QUOTA_PROJECT", "");
    return adcPath;
  }

  function makeVertexModel(overrides?: Record<string, unknown>) {
    return makeProviderModel("google-vertex", "google-vertex", "gemini-2.5-flash", {
      baseUrl: "https://{location}-aiplatform.googleapis.com",
      ...overrides,
    });
  }

  beforeEach(() => {
    guardedFetch.mockReset();
    resetGoogleVertexAdcState();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetGoogleVertexAdcState();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retains the selected Google status for the provider classifier", async () => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
    const error = { status: "UNAVAILABLE", message: "Request failed" };
    guardedFetch.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            ...error,
            attempts: [{ status: 503, type: "upstream_error", details: { error } }],
          },
        },
        { status: 503, headers: { "retry-after": "2" } },
      ),
    );
    const stream = await createGoogleVertexTransportStreamFn()(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      { apiKey: "fixture-key", openclawProviderRetryManaged: true },
    );
    const reply = await stream.result();
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(reply).toMatchObject({
      stopReason: "error",
      errorCode: "UNAVAILABLE",
      retryAfterMs: 2_000,
    });
    expect(
      GOOGLE_GEMINI_PROVIDER_HOOKS.classifyFailoverReason({
        provider: "google-vertex",
        code: reply.errorCode,
        errorMessage: reply.errorMessage ?? "",
      }),
    ).toBe("overloaded");
  });

  const attempt = (retryDelay: string) => ({
    details: {
      error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] },
    },
  });
  const rejectedAttempt = {
    details: {
      error: {
        code: "unknown_parameter",
        param: "mode",
        message: 'Invalid value for mode: "Retry after 75s"',
      },
    },
  };
  const busyAttempt = { details: { error: { message: "Resource exhausted" } } };
  const rawRejection = new Response("503: " + JSON.stringify(rejectedAttempt.details), {
    status: 503,
    headers: { "retry-after": "2", "content-type": "application/json" },
  });
  it.each<{ body: unknown; header: string; expected: number; status?: number; rejected?: boolean }>(
    [
      ...["body", "data"].flatMap((carrier) =>
        [
          attempt("75s").details,
          "Retry after 75 seconds",
          JSON.stringify([
            ...attempt("75s").details.error.details,
            { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
          ]),
        ].map((value) => ({
          body: { response: { [carrier]: value } },
          status: 503,
          header: "2",
          expected: 75000,
        })),
      ),
      ...["body", "data"].map((preview) => ({
        body: {
          attempts: [
            {
              response: {
                [preview]: { message: "Retry after 75s" },
                [preview === "body" ? "data" : "body"]: {
                  attempts: [{ details: { error: { message: "Retry after 2s" } } }],
                },
              },
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 2000,
      })),
      ...["body", "errorBody"].map((carrier) => ({
        body: {
          [carrier]: JSON.stringify([
            ...attempt("75s").details.error.details,
            { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
          ]),
        },
        status: 503,
        header: "2",
        expected: 75000,
      })),
      {
        body: {
          error: {
            message: "Retry after 75s",
            detail: { attempts: [{ details: { error: { message: "Retry after 2s" } } }] },
          },
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          attempts: [
            {
              status: 503,
              error: { code: "service_unavailable" },
              message: JSON.stringify(rejectedAttempt.details.error),
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          attempts: [
            {
              status: 503,
              details: [
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
                { message: "Try again in 12s" },
              ],
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          message: "Retry after 75s",
          error: { code: "service_unavailable", message: "Retry after 2s" },
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          attempts: [
            { status: 503, type: "usage_limit_reached", error: { code: "service_unavailable" } },
          ],
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          attempts: [
            {
              status: 503,
              details: [
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
                { status: 503, message: "Try again in 12s" },
              ],
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: { message: "Retry after 12s", error: { code: "service_unavailable" } },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          message: JSON.stringify([
            ...attempt("75s").details.error.details,
            { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
          ]),
          error: { message: "Retry after 2s" },
        },
        status: 503,
        header: "2",
        expected: 75000,
      },
      {
        body: {
          message: JSON.stringify({ status: "UNAVAILABLE", ...attempt("75s").details.error }),
          error: { message: "Unavailable" },
        },
        status: 503,
        header: "2",
        expected: 75000,
      },
      ...[503, "503", 429, "429"].map((serializedStatus) => ({
        body: {
          message: JSON.stringify({ status: serializedStatus, ...attempt("75s").details.error }),
          error: { message: "Unavailable" },
        },
        status: 503,
        header: "2",
        expected: Number(serializedStatus) === 503 ? 75000 : 2000,
      })),
      ...[429, 503].map((carrierStatus) => ({
        body: {
          error: {
            message: "Unavailable",
            response: { status: carrierStatus, data: attempt("75s").details },
          },
        },
        status: 503,
        header: "2",
        expected: carrierStatus === 503 ? 75000 : 2000,
      })),
      {
        body: {
          attempts: [
            {
              status: 429,
              details: {
                error: {
                  message: "Unavailable",
                  response: { status: 429, data: attempt("75s").details },
                },
              },
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 75000,
      },
      {
        body: { message: "Retry after 75s", error: { message: "Retry after 2s" } },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          error: {
            message: "Retry after 2s",
            details: [
              {
                details: [
                  { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
                ],
              },
              { message: "Resource exhausted" },
            ],
          },
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          message: "Retry after 12s",
          error: { code: "service_unavailable", detail: "Regional capacity exhausted" },
        },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          error: {
            message: "Retry after 2s",
            details: [
              {
                details: [
                  {
                    details: [
                      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
                    ],
                  },
                  { message: "Resource exhausted" },
                ],
              },
            ],
          },
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          error_description: "Retry after 75s",
          error: { message: "Retry after 2s" },
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { error: { details: { message: "Retry after 75 seconds" } } },
        status: 503,
        header: "2",
        expected: 75000,
      },
      {
        body: {
          attempts: [{ status: 503, code: "unknown_parameter", error: { status: "UNAVAILABLE" } }],
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: { error: { details: { error: { message: "Retry after 75 seconds" } } } },
        status: 503,
        header: "2",
        expected: 75000,
      },
      {
        body: { attempts: [{ status: 503, details: { error: { status: "unknown_parameter" } } }] },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: {
          error: {
            details: [
              { reason: "CAPACITY", message: "Retry after 75 seconds" },
              { reason: "REGION", message: "Regional capacity" },
            ],
          },
        },
        status: 503,
        header: "2",
        expected: 75000,
        rejected: false,
      },
      {
        body: {
          error: {
            message: "Retry after 75 seconds",
            attempts: [{ status: 503, details: { error: { message: "Retry after 2 seconds" } } }],
          },
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: false,
      },
      {
        body: { error: { details: { error: { code: "unknown_parameter" } } } },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: rawRejection,
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: {
          error: JSON.stringify({ ...rejectedAttempt.details.error, attempts: [busyAttempt] }),
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: [
          {
            message: "Resource exhausted",
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
          },
          { message: "Resource exhausted" },
        ],
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: new Response('503: {"message":"Resource exhausted","detail":"Try again in 12s"}', {
          status: 503,
          headers: { "retry-after": "2" },
        }),
        header: "2",
        expected: 12000,
      },
      {
        body: {
          detail: { ...rejectedAttempt.details.error, message: "Request could not be processed" },
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: { message: "Resource exhausted", detail: { message: "Try again in 12s" } },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          message: "Resource exhausted",
          detail: '503: [{"message":"Try again in 75s"},{"message":"Resource exhausted"}]',
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { error: "temporarily_unavailable", error_description: "Try again in 12s" },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: { message: '503: [{"message":"Try again in 75s"},{"message":"Resource exhausted"}]' },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { type: "invalid_request_error", param: "mode", detail: { attempts: [busyAttempt] } },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          error: { code: "service_unavailable", message: busyAttempt.details.error.message },
          message: JSON.stringify(rejectedAttempt.details.error),
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { message: JSON.stringify(attempt("12s").details) },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: { error: { details: [{ message: "Try again in 12s" }] } },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          error: { code: "service_unavailable", message: "Resource exhausted" },
          message: JSON.stringify(attempt("75s").details),
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          attempts: [{ status: 503, details: [attempt("75s").details, busyAttempt.details] }],
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { error: { details: ["Try again in 12s"] } },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          attempts: [
            {
              status: 503,
              message: '503: [{"message":"Try again in 75s"},{"message":"Resource exhausted"}]',
              details: busyAttempt.details,
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { attempts: [{ status: 503, error: { code: "unknown_parameter" } }] },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: {
          attempts: [
            {
              status: 503,
              details: [
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
                {
                  "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                  reason: "RESOURCE_EXHAUSTED",
                },
              ],
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          attempts: [{ status: 503, message: JSON.stringify({ message: "Try again in 12s" }) }],
        },
        status: 503,
        header: "2",
        expected: 12000,
      },
      {
        body: {
          attempts: [{ status: 503, message: JSON.stringify(rejectedAttempt.details.error) }],
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: {
          attempts: [
            {
              status: 503,
              details: [
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
                "Resource exhausted",
              ],
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 12000,
      },
      ...["body", "errorBody", "error"].flatMap((field) => [
        {
          body: { message: "Resource exhausted", [field]: JSON.stringify(attempt("12s").details) },
          header: "2",
          expected: 12000,
        },
        {
          body: {
            message: "Resource exhausted",
            [field]:
              "503: " +
              JSON.stringify({
                code: "unknown_parameter",
                error: "validation failed",
                received: { retryDelay: "75s" },
              }),
          },
          status: 503,
          header: "2",
          expected: 2000,
          rejected: true,
        },
      ]),
      {
        body: {
          attempts: [
            {
              code: "unknown_parameter",
              details: { message: rejectedAttempt.details.error.message },
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: {
          attempts: [
            {
              type: "invalid_request_error",
              details: { error: { param: "mode", message: "Request rejected" } },
            },
          ],
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: {
          message: "Resource exhausted",
          error: "429: " + JSON.stringify(attempt("12s").details),
        },
        header: "2",
        expected: 12000,
      },
      {
        body: { error: { attempts: [busyAttempt, rejectedAttempt] } },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: { attempts: [rejectedAttempt, busyAttempt] },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: {
          attempts: [{ details: JSON.stringify({ attempts: [busyAttempt, rejectedAttempt] }) }],
        },
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: JSON.stringify({ message: "Resource exhausted", ...attempt("12s").details.error }),
        header: "2",
        expected: 12000,
      },
      {
        body: rejectedAttempt.details,
        status: 503,
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: { error: { type: "invalid_request_error", param: "mode", message: "Invalid value" } },
        header: "2",
        expected: 2000,
        rejected: true,
      },
      {
        body: { error: { message: "Resource exhausted" } },
        status: 503,
        header: "2",
        expected: 2000,
      },
      {
        body: { error: { message: 'Invalid value for mode: "retry in 75 seconds"' } },
        header: "2",
        expected: 2000,
      },
      {
        body: { error: { attempts: [attempt("75s"), attempt("12s")] } },
        header: "2",
        expected: 12000,
      },
      {
        body: { error: { attempts: [attempt("75s"), attempt("1.5s")] } },
        header: "1",
        expected: 1500,
      },
      {
        body: [{ param: "mode", message: 'Invalid value: "Retry after 75s"' }],
        header: "2",
        expected: 2000,
      },
      {
        body: {
          error: {
            attempts: [
              attempt("75s"),
              {
                details: {
                  message: "Retry after 12s",
                  attempts: [attempt("75s"), { details: { message: "Resource exhausted" } }],
                },
              },
            ],
          },
        },
        header: "2",
        expected: 12000,
      },
      {
        body: {
          error: {
            message: "Retry after 12s",
            attempts: [{ details: { message: "Resource exhausted" } }],
          },
        },
        header: "2",
        expected: 12000,
      },
    ],
  )(
    "honors the $expected ms Vertex minimum for both retry owners ($body)",
    async ({ body, header, expected, status = 429, rejected = false }) => {
      vi.useFakeTimers();
      vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
      vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
      for (const managed of [true, false]) {
        const started = Date.now();
        const sentAt: number[] = [];
        guardedFetch.mockReset().mockImplementation(async () => {
          sentAt.push(Date.now() - started);
          return sentAt.length === 1
            ? body instanceof Response
              ? body.clone()
              : Response.json(body, { status, headers: { "retry-after": header } })
            : response([terminal]);
        });
        const stream = await createGoogleVertexTransportStreamFn()(
          makeVertexModel(),
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          { apiKey: "fixture-key", openclawProviderRetryManaged: managed, maxRetryDelayMs: 2_000 },
        );
        const result = stream.result();
        const retries = !managed && !rejected && expected <= 2000;
        await vi.runAllTimersAsync();
        expect(sentAt).toEqual(retries ? [0, expected] : [0]);
        await expect(result).resolves.toMatchObject(
          retries ? completedResponse : { stopReason: "error", retryAfterMs: expected },
        );
      }
    },
  );

  const carrierWaitMessage = "Try again in 75 seconds";
  const nestedRetryInfo = () => ({
    details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
  });
  const googleRestTimingCases = [
    { name: "stale Google 429", code: 429, status: "RESOURCE_EXHAUSTED", wait: 2_000 },
    { name: "matching Google 503", code: 503, status: "UNAVAILABLE", wait: 75_000 },
    {
      name: "selected Google 429",
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      wait: 75_000,
      proxy: true,
    },
    { name: "application 429", code: 429, status: "APPLICATION_QUOTA", wait: 75_000 },
    { name: "unqualified code 429", code: 429, wait: 75_000 },
    { name: "inconsistent Google pair", code: 429, status: "UNAVAILABLE", wait: 75_000 },
    { name: "gRPC quota code", code: 8, status: "RESOURCE_EXHAUSTED", wait: 75_000 },
  ];
  it.each(
    [
      ...googleRestTimingCases.flatMap(({ name, code, status, wait, proxy }) => {
        const error = { code, status, ...nestedRetryInfo() };
        const diagnostic = proxy
          ? { code: 503, status: "UNAVAILABLE", attempts: [{ code, status, details: { error } }] }
          : error;
        return [
          { name: `${name} as the direct HTTP body`, body: diagnostic, wait, typed: true },
          {
            name: `${name} in direct HTTP body.error`,
            body: { error: diagnostic },
            wait,
            typed: true,
          },
        ];
      }),
      { name: "matching text", response: { status: 503, error: carrierWaitMessage }, wait: 75_000 },
      { name: "stale text", response: { status: 429, error: carrierWaitMessage }, wait: 2_000 },
      {
        name: "stale envelope",
        response: { status: 429, error: { status: 429, message: carrierWaitMessage } },
        wait: 2_000,
      },
      ...(["error", "body", "data"] as const).flatMap((carrier) => [
        {
          name: `matching response.${carrier}`,
          response: { status: 503, [carrier]: { status: 503, message: carrierWaitMessage } },
          wait: 75_000,
        },
        {
          name: `stale direct response.${carrier}`,
          response: { status: 503, [carrier]: { status: 429, message: carrierWaitMessage } },
          wait: 2_000,
        },
        {
          name: `selected proxy attempt in response.${carrier}`,
          response: {
            status: 503,
            [carrier]: {
              status: 503,
              attempts: [{ status: 429, details: { status: 429, message: carrierWaitMessage } }],
            },
          },
          wait: 75_000,
        },
      ]),
      ...(["error", "body", "data"] as const).flatMap((carrier) =>
        [
          { status: 429, serialized: false },
          { status: 429, serialized: true },
          { status: 503, serialized: false },
          { status: 503, serialized: true },
          { status: 429, serialized: false, proxy: true },
        ].map(({ status, serialized, proxy }) => {
          const error = { status, ...nestedRetryInfo() };
          const nested = proxy
            ? { error: { status: 503, attempts: [{ status, details: { error } }] } }
            : { error };
          return {
            name: proxy
              ? `nested selected proxy 429 in response.${carrier}`
              : `nested ${status} response.${carrier} (serialized ${serialized})`,
            response: { status: 503, [carrier]: serialized ? JSON.stringify(nested) : nested },
            wait: proxy || status === 503 ? 75_000 : 2_000,
            typed: true,
          };
        }),
      ),
      ...(["error", "body", "data"] as const).flatMap((carrier) =>
        (
          [
            "error",
            "body",
            "errorBody",
            "detail",
            "details",
            "message",
            "error_description",
          ] as const
        ).flatMap((wrapper) =>
          [429, 503].map((status) => {
            const nested = { error: { status, ...nestedRetryInfo() } };
            const wrapped =
              wrapper === "details"
                ? [nested]
                : wrapper === "message" || wrapper === "error_description"
                  ? JSON.stringify(nested)
                  : nested;
            return {
              name: `nested ${status} response.${carrier}.${wrapper}.error`,
              response: { status: 503, [carrier]: { [wrapper]: wrapped } },
              wait: status === 503 ? 75_000 : 2_000,
              typed: true,
            };
          }),
        ),
      ),
      ...[429, 503].map((status) => ({
        name: `nested ${status} in a response.data details list`,
        response: {
          status: 503,
          data: { details: [[[[{ body: { error: { status, ...nestedRetryInfo() } } }]]]] },
        },
        wait: status === 503 ? 75_000 : 2_000,
        typed: true,
      })),
      {
        name: "selected proxy 429 through mixed direct wrappers",
        response: {
          status: 503,
          data: {
            body: {
              detail: {
                attempts: [
                  { status: 429, details: { error: { status: 429, ...nestedRetryInfo() } } },
                ],
              },
            },
          },
        },
        wait: 75_000,
        typed: true,
      },
      ...(["error", "body", "data"] as const).flatMap((carrier) =>
        googleRestTimingCases.flatMap(({ name, code, status, wait, proxy }) =>
          [false, true].map((serialized) => {
            const error = { code, status, ...nestedRetryInfo() };
            const diagnostic = proxy
              ? {
                  code: 503,
                  status: "UNAVAILABLE",
                  attempts: [{ code, status, details: { error } }],
                }
              : error;
            return {
              name: `${name} in response.${carrier} (serialized ${serialized})`,
              response: {
                status: 503,
                [carrier]: serialized
                  ? JSON.stringify({ body: { error: diagnostic } })
                  : diagnostic,
              },
              wait,
              typed: true,
            };
          }),
        ),
      ),
    ].flatMap((test) => [false, true].map((managed) => Object.assign({ managed }, test))),
  )("uses active Vertex response carrier timing ($name, managed $managed)", async (test) => {
    const { managed, wait } = test;
    vi.useFakeTimers();
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
    const body = "body" in test ? test.body : { response: test.response };
    const started = Date.now();
    const sentAt: number[] = [];
    guardedFetch.mockReset().mockImplementation(async () => {
      sentAt.push(Date.now() - started);
      return sentAt.length === 1
        ? Response.json(body, { status: 503, headers: { "retry-after": "2" } })
        : response([terminal]);
    });
    const stream = await createGoogleVertexTransportStreamFn()(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      { apiKey: "fixture-key", openclawProviderRetryManaged: managed, maxRetryDelayMs: 2_000 },
    );
    const pending = stream.result();
    await vi.runAllTimersAsync();
    const retryLocally = wait === 2_000 && !managed;
    expect.soft(sentAt).toEqual(retryLocally ? [0, 2_000] : [0]);
    const result = await pending;
    expect(result).toMatchObject(
      retryLocally ? completedResponse : { stopReason: "error", retryAfterMs: wait },
    );
    if (!retryLocally) {
      expect(result.errorBody).toContain("typed" in test ? "75s" : carrierWaitMessage);
    }
  });

  it("retries pre-stream 503/429 when Retry-After fits within the local delay allowance", async () => {
    vi.useFakeTimers();
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi.fn(async () =>
      Response.json({ access_token: "ya29.retry-token", token_type: "Bearer", expires_in: 3600 }),
    );
    guardedFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: "temporarily unavailable" } }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "1" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "quota exceeded", status: "RESOURCE_EXHAUSTED" } }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(response([terminal]));

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 60_000,
        fetch: tokenFetch,
      } as never,
    );
    const resultPromise = stream.result();
    await vi.advanceTimersByTimeAsync(2_200);
    const result = await resultPromise;

    expect(guardedFetch).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject(completedResponse);
  });

  it("does not shorten server Retry-After minimums that exceed the local delay cap", async () => {
    vi.useFakeTimers();
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi.fn(async () =>
      Response.json({ access_token: "ya29.retry-token", token_type: "Bearer", expires_in: 3600 }),
    );
    guardedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "3600" },
      }),
    );

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 60_000,
        fetch: tokenFetch,
      } as never,
    );
    const result = await stream.result();

    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("429");
  });

  it("defers headerless 429 responses whose google.rpc.RetryInfo delay exceeds the local cap", async () => {
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi.fn(async () =>
      Response.json({ access_token: "ya29.retry-token", token_type: "Bearer", expires_in: 3600 }),
    );
    guardedFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: "Resource exhausted",
            status: "RESOURCE_EXHAUSTED",
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "32s" }],
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    );

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 60_000,
        fetch: tokenFetch,
      } as never,
    );
    const result = await stream.result();

    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("429");
  });

  it("honors google.rpc.RetryInfo delay within the local cap before replaying", async () => {
    vi.useFakeTimers();
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi.fn(async () =>
      Response.json({ access_token: "ya29.retry-token", token_type: "Bearer", expires_in: 3600 }),
    );
    guardedFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: "Resource exhausted",
              status: "RESOURCE_EXHAUSTED",
              details: [
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.2s" },
              ],
            },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(response([terminal]));

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 60_000,
        fetch: tokenFetch,
      } as never,
    );
    const resultPromise = stream.result();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(150);
    const result = await resultPromise;

    expect(guardedFetch).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject(completedResponse);
  });

  it("defers headerless 429 responses whose error.message retry guidance exceeds the local cap", async () => {
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi.fn(async () =>
      Response.json({ access_token: "ya29.retry-token", token_type: "Bearer", expires_in: 3600 }),
    );
    guardedFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: "Quota exceeded. Please retry in 45s.",
            status: "RESOURCE_EXHAUSTED",
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    );

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 60_000,
        fetch: tokenFetch,
      } as never,
    );
    const result = await stream.result();

    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("429");
  });

  it("does not retry mid-stream SSE errors after the first chunk arrives", async () => {
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi.fn(async () =>
      Response.json({ access_token: "ya29.partial-token", token_type: "Bearer", expires_in: 3600 }),
    );
    guardedFetch.mockResolvedValueOnce(
      new Response(
        'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\ndata: {bad json\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 0,
        fetch: tokenFetch,
      } as never,
    );
    const result = await stream.result();

    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("error");
    expect(result.content).toEqual([{ type: "text", text: "partial" }]);
  });

  it("clears cached ADC tokens and retries once on 401 when using effective ADC", async () => {
    await makeAuthorizedUserAdcEnv();
    const tokenFetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ access_token: "ya29.stale-token", token_type: "Bearer", expires_in: 3600 }),
      )
      .mockResolvedValueOnce(
        Response.json({ access_token: "ya29.fresh-token", token_type: "Bearer", expires_in: 3600 }),
      );
    guardedFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: "Request had invalid authentication credentials.",
              status: "UNAUTHENTICATED",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(response([terminal]));

    const streamFn = createGoogleVertexTransportStreamFn();
    const stream = await streamFn(
      makeVertexModel(),
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "gcp-vertex-credentials",
        maxRetryDelayMs: 0,
        fetch: tokenFetch,
      } as never,
    );
    const result = await stream.result();

    expect(tokenFetch).toHaveBeenCalledTimes(2);
    expect(guardedFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(guardedFetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer ya29.stale-token",
    );
    expect(new Headers(guardedFetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(
      "Bearer ya29.fresh-token",
    );
    expect(result).toMatchObject(completedResponse);
  });

  it.each([
    ["literal API key", { apiKey: "literal-key" }, {}],
    [
      "caller Authorization header",
      { apiKey: "gcp-vertex-credentials", headers: { Authorization: "Bearer caller" } },
      {},
    ],
    [
      "model Authorization header",
      { apiKey: "gcp-vertex-credentials" },
      { headers: { authorization: "Bearer model" } },
    ],
    [
      "caller null Authorization override",
      { apiKey: "gcp-vertex-credentials", headers: { Authorization: null } },
      {},
    ],
  ])(
    "does not clear ADC cache or replay 401 when auth is overridden via %s",
    async (_label, extraOptions, modelOverrides) => {
      await makeAuthorizedUserAdcEnv();
      const tokenFetch = vi.fn(async () =>
        Response.json({ access_token: "ya29.cached-adc", token_type: "Bearer", expires_in: 3600 }),
      );
      guardedFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: "Request had invalid authentication credentials.",
              status: "UNAUTHENTICATED",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      );

      const streamFn = createGoogleVertexTransportStreamFn();
      const stream = await streamFn(
        makeVertexModel(modelOverrides),
        { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
        {
          maxRetryDelayMs: 0,
          fetch: tokenFetch,
          ...extraOptions,
        } as never,
      );
      const result = await stream.result();

      expect(guardedFetch).toHaveBeenCalledTimes(1);
      expect(result.stopReason).toBe("error");
      expect(tokenFetch.mock.calls.length).toBeLessThanOrEqual(1);
    },
  );
});

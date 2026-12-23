import { beforeEach, describe, expect, it, vi } from "vitest";
import { postJson } from "./post-json.js";
import { withRemoteHttpResponse } from "./remote-http.js";
import {
  expectPendingResponseAbort,
  streamingTextResponse,
} from "./response-snippet.test-harness.js";

vi.mock("./remote-http.js", () => ({
  withRemoteHttpResponse: vi.fn(),
}));

const remoteHttpMock = vi.mocked(withRemoteHttpResponse);

function post(
  response: () => Response,
  options: Partial<
    Pick<Parameters<typeof postJson>[0], "signal" | "maxResponseBytes" | "parse">
  > = {},
) {
  remoteHttpMock.mockImplementationOnce(async (params) => await params.onResponse(response()));
  return postJson({
    url: "https://memory.example/v1/post",
    headers: {},
    body: {},
    errorPrefix: "post failed",
    parse: () => ({}),
    ...options,
  });
}

describe("postJson", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards the abort signal and parses JSON on success", async () => {
    const controller = new AbortController();
    remoteHttpMock.mockImplementationOnce(async (params) => {
      expect(params.signal).toBe(controller.signal);
      return await params.onResponse(
        new Response(JSON.stringify({ data: [{ embedding: [1, 2] }] })),
      );
    });

    const result = await postJson({
      url: "https://memory.example/v1/post",
      headers: { Authorization: "Bearer test" },
      body: { input: ["x"] },
      signal: controller.signal,
      errorPrefix: "post failed",
      parse: (payload) => payload,
    });

    expect(result).toEqual({ data: [{ embedding: [1, 2] }] });
  });

  it.for([200, 429])("aborts response body reads for HTTP %s", (status, { signal }) =>
    expectPendingResponseAbort({
      status,
      reason: new Error("body aborted"),
      notStartedMessage: "POST JSON read did not start",
      testSignal: signal,
      start: (response, callerSignal) => post(() => response, { signal: callerSignal }),
    }),
  );

  it("preserves HTTP cooldown and structured quota metadata", async () => {
    await expect(
      post(
        () =>
          new Response(
            JSON.stringify({ error: { code: "insufficient_quota", message: "Quota exhausted" } }),
            { status: 429, headers: { "Retry-After": "18" } },
          ),
      ),
    ).rejects.toMatchObject({
      status: 429,
      statusCode: 429,
      errorCode: "insufficient_quota",
      retryAfterMs: 18_000,
    });
  });

  it("bounds non-ok response bodies before formatting the error", async () => {
    let canceled = false;
    await expect(
      post(() =>
        streamingTextResponse({
          body: "x".repeat(12_000),
          status: 502,
          onCancel: () => {
            canceled = true;
          },
        }),
      ),
    ).rejects.toMatchObject({ status: 502, errorBody: `${"x".repeat(499)}…` });
    expect(canceled).toBe(true);
  });

  it("wraps malformed success JSON with the request error prefix", async () => {
    await expect(post(() => new Response("{ nope", { status: 200 }))).rejects.toThrow(
      "post failed: malformed JSON response",
    );
  });

  it("rejects successful JSON responses with oversized content-length", async () => {
    let canceled = false;
    await expect(
      post(
        () =>
          streamingTextResponse({
            body: "{}",
            status: 200,
            headers: { "content-length": "00032" },
            onCancel: () => {
              canceled = true;
            },
          }),
        { maxResponseBytes: 8 },
      ),
    ).rejects.toThrow("post failed: response body too large: 32 bytes (limit: 8 bytes)");
    expect(canceled).toBe(true);
  });

  it("accepts leading-zero content-length values on successful JSON responses", async () => {
    const result = await post(
      () =>
        new Response("{}", {
          status: 200,
          headers: { "content-length": "0002" },
        }),
      { maxResponseBytes: 8, parse: (payload) => payload },
    );

    expect(result).toEqual({});
  });

  it("cancels successful JSON responses that exceed the streaming byte cap", async () => {
    let canceled = false;
    await expect(
      post(
        () =>
          streamingTextResponse({
            body: `{"data":"${"x".repeat(32)}"}`,
            status: 200,
            onCancel: () => {
              canceled = true;
            },
          }),
        { maxResponseBytes: 16 },
      ),
    ).rejects.toThrow("post failed: response body too large");
    expect(canceled).toBe(true);
  });
});

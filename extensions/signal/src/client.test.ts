import { Buffer } from "node:buffer";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { signalCheck, signalRpcRequest, streamSignalEvents } from "./client.js";
import { expectPreparedHandoff, useSignalHttpServer } from "./client.test-support.js";
import { runSignalSseLoop, type SignalStatusSink } from "./sse-reconnect.js";

vi.mock("openclaw/plugin-sdk/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/core")>()),
  generateSecureUuid: () => "test-id",
}));

const withSignalServer = useSignalHttpServer();
const rpc = (baseUrl: string, options: Partial<Parameters<typeof signalRpcRequest>[2]> = {}) =>
  signalRpcRequest("version", undefined, { baseUrl, ...options });
const stream = (baseUrl: string, options: Partial<Parameters<typeof streamSignalEvents>[0]> = {}) =>
  streamSignalEvents({ baseUrl, onEvent: () => {}, ...options });
const reply = (body: string | Buffer, status = 200) =>
  withSignalServer((_req, res) => {
    res.writeHead(status);
    res.end(body);
  });
const sse = (body: string) =>
  withSignalServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(body);
  });

afterEach(() => vi.restoreAllMocks());

it.each([
  { status: 400, message: "Account Selection Required", requests: 1 },
  { status: 503, message: "Try Again Later", requests: 2 },
])("publishes the native HTTP $status lifecycle and makes $requests requests", async (expected) => {
  const abort = new AbortController();
  let requests = 0;
  const statusSink = vi.fn<SignalStatusSink>(() => {
    if (expected.status === 503 && requests === 2) {
      abort.abort();
    }
  });
  const baseUrl = await withSignalServer((_request, response) => {
    requests += 1;
    if (expected.status === 400 && requests === 2) {
      abort.abort();
    }
    response.statusMessage = expected.message;
    response.writeHead(expected.status, { "content-type": "text/plain" });
    response.end("rejected\n");
  });
  await runSignalSseLoop({
    baseUrl,
    account: "+15555550100",
    abortSignal: abort.signal,
    runtime: createRuntimeSpies(),
    onEvent: vi.fn(),
    statusSink,
    policy: expected.status === 503 ? { initialMs: 1, maxMs: 1, factor: 1, jitter: 0 } : undefined,
  });
  expect(requests).toBe(expected.requests);
  const patches = statusSink.mock.calls.map(([patch]) => patch);
  expect(patches).toEqual(
    expected.status === 400
      ? [
          {
            lifecycle: "blocked",
            terminalDisconnect: true,
            connected: false,
            lastError:
              "Signal daemon rejected the event stream: Signal SSE failed (400 Account Selection Required). Check the configured account and daemon URL, fix the daemon or proxy response, then restart the channel.",
          },
        ]
      : Array.from({ length: 2 }, () =>
          expect.objectContaining({ lifecycle: "recovering", connected: false }),
        ),
  );
  if (expected.status === 503) {
    expect(patches).not.toContainEqual(expect.objectContaining({ terminalDisconnect: true }));
  }
});

it.each(["", 'event: receive\ndata: {"envelope":{}}\n\n'])(
  "reports a cleanly closed HTTP event stream as a lost connection (%j)",
  async (body) => {
    const abort = new AbortController();
    const runtime = createRuntimeSpies();
    const statusSink = vi.fn<SignalStatusSink>((patch) => {
      if (patch.lifecycle === "recovering") {
        abort.abort();
      }
    });
    await runSignalSseLoop({
      baseUrl: await sse(body),
      abortSignal: abort.signal,
      runtime,
      onEvent: vi.fn(),
      statusSink,
    });

    expect(statusSink).toHaveBeenLastCalledWith({
      lifecycle: "recovering",
      connected: false,
      lastError: expect.stringContaining("Signal daemon closed the event stream"),
    });
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Signal connection lost"));
  },
);

it("keeps an idle HTTP stream quiet through intentional shutdown", async () => {
  const abort = new AbortController();
  const runtime = createRuntimeSpies();
  const statusSink = vi.fn<SignalStatusSink>((patch) => {
    if (patch.lifecycle === "ready") {
      abort.abort();
    }
  });
  const baseUrl = await withSignalServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
  });
  await runSignalSseLoop({
    baseUrl,
    abortSignal: abort.signal,
    runtime,
    onEvent: vi.fn(),
    statusSink,
  });

  expect(statusSink).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ lifecycle: "ready", connected: true }),
  );
  expect(runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("connection lost"));
});

describe("signalRpcRequest", () => {
  it.each([false, true])(
    "prepares the HTTP handoff and rechecks its caller after waiting (revoked=%s)",
    (revoked) =>
      expectPreparedHandoff(revoked, async ({ arrive, response, assertHandoff }) => {
        const result = { sent: true };
        const baseUrl = await withSignalServer(async (_req, res) => {
          arrive();
          await response;
          res.end(JSON.stringify({ jsonrpc: "2.0", id: "test-id", result }));
        });
        const request = vi.spyOn(http, "request");
        return {
          send: () =>
            signalRpcRequest(
              "send",
              { message: "prepared" },
              {
                baseUrl,
                assertDirectAdapterHandoff: assertHandoff,
              },
            ),
          assertCount: (count) => expect(request).toHaveBeenCalledTimes(count),
          result,
        };
      }),
  );

  it("rejects malformed UTF-8 bytes before JSON parsing", async () => {
    const baseUrl = await reply(
      Buffer.from('{"jsonrpc":"2.0","result":{"version":"\xff"},"id":"test-id"}', "latin1"),
    );
    await expect(rpc(baseUrl)).rejects.toBeInstanceOf(TypeError);
  });

  it.each([
    [
      "not-json",
      502,
      {
        message: "Signal RPC returned malformed JSON (status 502)",
        cause: expect.any(SyntaxError),
      },
    ],
    [
      '{"jsonrpc":"2.0","id":"test-id"}',
      200,
      {
        message: "Signal RPC returned invalid response envelope (status 200)",
      },
    ],
    ["x".repeat(1_048_577), 200, { message: "Signal HTTP response exceeded size limit" }],
  ] as const)("rejects invalid RPC response %#", async (body, status, error) => {
    const result = rpc(await reply(body, status));
    await expect(result).rejects.toBeInstanceOf(Error);
    await expect(result).rejects.toMatchObject(error);
  });
  it.each([
    [
      "retry and proof",
      [
        { type: "RATE_LIMIT_FAILURE", retryAfterSeconds: 61 },
        { type: "RATE_LIMIT_FAILURE", retryAfterSeconds: 120, token: "challenge-secret" },
        { type: "SUCCESS", retryAfterSeconds: 999, token: "ignored" },
      ],
      "Signal RPC -5: Failed to send message due to rate limiting (rate limited: retry after 120s; verification proof also requested)",
    ],
    [
      "retry or proof for one recipient",
      [{ type: "RATE_LIMIT_FAILURE", retryAfterSeconds: 90, token: "challenge-secret" }],
      "Signal RPC -5: Failed to send message due to rate limiting (rate limited: retry after 90s, or complete the requested verification proof)",
    ],
    [
      "untimed limit alongside proof",
      [
        { type: "RATE_LIMIT_FAILURE" },
        { type: "RATE_LIMIT_FAILURE", retryAfterSeconds: 120, token: "challenge-secret" },
      ],
      "Signal RPC -5: Failed to send message due to rate limiting (rate limited: retry after 120s; verification proof also requested)",
    ],
    [
      "retry only",
      [{ type: "RATE_LIMIT_FAILURE", retryAfterSeconds: 45 }],
      "Signal RPC -5: Failed to send message due to rate limiting (rate limited: retry after 45s)",
    ],
    [
      "proof only",
      [{ type: "RATE_LIMIT_FAILURE", token: "challenge-secret" }],
      "Signal RPC -5: Failed to send message due to rate limiting (rate limited: verification proof requested)",
    ],
    [
      "no usable facts",
      [{ type: "RATE_LIMIT_FAILURE", retryAfterSeconds: "soon", token: "" }, null, "junk"],
      "Signal RPC -5: Failed to send message due to rate limiting (rate limited)",
    ],
  ] as const)("surfaces rate-limit facts over HTTP: %s", async (_name, results, message) => {
    const baseUrl = await reply(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "test-id",
        error: {
          code: -5,
          message: "Failed to send message due to rate limiting",
          data: { response: { timestamp: 1, results } },
        },
      }),
    );
    const request = rpc(baseUrl);
    await expect(request).rejects.toMatchObject({ message });
    const error = await request.catch((err: unknown) => err);
    expect((error as Error).message).not.toContain("challenge-secret");
  });

  it.each([
    [{ code: -32000, message: "boom" }, "Signal RPC -32000: boom"],
    [
      {
        code: -32000,
        message: "boom",
        data: { response: { results: [{ type: "RATE_LIMIT_FAILURE", retryAfterSeconds: 30 }] } },
      },
      "Signal RPC -32000: boom",
    ],
    [
      { code: -5, message: "Failed to send message due to rate limiting", data: "junk" },
      "Signal RPC -5: Failed to send message due to rate limiting",
    ],
    [
      {
        code: -5,
        message: "Failed to send message due to rate limiting",
        data: { response: { results: [{ type: "SUCCESS", retryAfterSeconds: 30 }] } },
      },
      "Signal RPC -5: Failed to send message due to rate limiting",
    ],
  ] as const)("keeps non-rate-limit HTTP errors unchanged %#", async (rpcError, message) => {
    const baseUrl = await reply(JSON.stringify({ jsonrpc: "2.0", id: "test-id", error: rpcError }));
    await expect(rpc(baseUrl)).rejects.toMatchObject({ message });
  });

  it("rejects credentialed base URLs", async () => {
    await expect(rpc("http://user:pass@127.0.0.1:8080")).rejects.toThrow(
      "Signal base URL must not include credentials",
    );
  });

  it("uses an absolute deadline for slow-drip RPC responses", async () => {
    const baseUrl = await withSignalServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const interval = setInterval(() => res.write(" "), 5);
      res.on("close", () => clearInterval(interval));
    });

    await expect(rpc(baseUrl, { timeoutMs: 25 })).rejects.toThrow(
      "Signal HTTP exceeded deadline after 25ms",
    );
  });
});

describe("signalCheck", () => {
  it.each([
    [200, Buffer.from([0xff]), { ok: true, status: 200, error: null }],
    [503, "down", { ok: false, status: 503, error: "HTTP 503" }],
  ] as const)("reports status %s without decoding the body", async (status, body, expected) => {
    await expect(signalCheck(await reply(body, status))).resolves.toEqual(expected);
  });
});

describe("streamSignalEvents", () => {
  it("preserves path-prefixed base URLs for event streams", async () => {
    type StreamEvent = Parameters<Parameters<typeof streamSignalEvents>[0]["onEvent"]>[0];
    const events: StreamEvent[] = [];
    const onStreamOpen = vi.fn();
    const serverUrl = await withSignalServer((req, res) => {
      expect(req.url).toBe("/signal/api/v1/events?account=%2B15555550123");
      expect(req.headers.accept).toBe("text/event-stream");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('id: 42\nevent: message\ndata: {"group":true}\n\n');
    });

    await stream(`${serverUrl}/signal`, {
      account: "+15555550123",
      onEvent: (event) => events.push(event),
      onStreamOpen,
    });

    expect(onStreamOpen).toHaveBeenCalledOnce();
    expect(events).toEqual([{ id: "42", event: "message", data: '{"group":true}' }]);
  });

  it("propagates receive-handler failures to the stream", async () => {
    const appendError = new Error("durable append failed");
    await expect(
      stream(await sse('event: receive\ndata: {"envelope":{}}\n\n'), {
        onEvent: async () => {
          throw appendError;
        },
      }),
    ).rejects.toBe(appendError);
  });

  it.each([
    [25, "Error", "Signal SSE connection timed out after 25ms"],
    [0, "AbortError", "Signal SSE aborted"],
  ] as const)("bounds a headerless stream with timeout %s", async (timeoutMs, name, message) => {
    const baseUrl = await withSignalServer(() => {});
    const controller = new AbortController();
    const timer = timeoutMs === 0 ? setTimeout(() => controller.abort(), 25) : undefined;
    timer?.unref?.();
    await expect(
      stream(baseUrl, { timeoutMs, abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name, message });
  });

  it("delivers coalesced SSE events larger than the line limit in total", async () => {
    const payloads = ["x".repeat(1_048_570), "second"];
    const baseUrl = await sse(payloads.map((data) => `event: receive\ndata: ${data}\n\n`).join(""));
    const received: (string | undefined)[] = [];
    await stream(baseUrl, { onEvent: ({ data }) => received.push(data) });
    expect(received).toEqual(payloads);
  });

  it.each(["", "\n"])("rejects oversized SSE lines ending in %j", async (ending) => {
    await expect(stream(await sse(`data: ${"🙂".repeat(262_145)}${ending}`))).rejects.toThrow(
      "Signal SSE buffer exceeded size limit",
    );
  });

  it("rejects oversized SSE events split across smaller data lines", async () => {
    const baseUrl = await sse(`data: ${"x".repeat(4096)}\n`.repeat(260));

    await expect(stream(baseUrl)).rejects.toThrow("Signal SSE event data exceeded size limit");
  });
});

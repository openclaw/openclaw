import { calculateRetryBackoff } from "matrix-js-sdk/lib/http-api/index.js";
import { createClient } from "matrix-js-sdk/lib/matrix.js";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixMediaSizeLimitError } from "../media-errors.js";
import { createMatrixGuardedFetch, performMatrixRequest } from "./transport.js";
import { clearTestUndiciRuntimeDepsOverride, stubRuntimeFetch } from "./undici.test-support.js";

function requestMatrix(overrides: Partial<Parameters<typeof performMatrixRequest>[0]> = {}) {
  return performMatrixRequest({
    homeserver: "http://127.0.0.1:8008",
    accessToken: "token",
    method: "GET",
    endpoint: "/_matrix/client/v3/account/whoami",
    timeoutMs: 5000,
    ssrfPolicy: { allowPrivateNetwork: true },
    ...overrides,
  });
}

type RecordedRequest = { url: string | undefined; authorization: string | undefined };
function withJsonServer(
  body: object,
  run: (url: string, requests: RecordedRequest[]) => Promise<void>,
) {
  const requests: RecordedRequest[] = [];
  return withServer(
    (request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    },
    (url) => run(url, requests),
  );
}

const guardedFetch = () => createMatrixGuardedFetch({ ssrfPolicy: { allowPrivateNetwork: true } });

function stubResponse(body: BodyInit | null, headers?: HeadersInit) {
  const runtimeFetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(body, { status: 200, headers }),
  );
  stubRuntimeFetch(runtimeFetch);
  return runtimeFetch;
}

async function expectIdleTimeout(raw: boolean) {
  vi.useFakeTimers();
  try {
    stubResponse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      }),
      raw ? undefined : { "content-type": "application/json" },
    );
    const request = requestMatrix({
      raw,
      maxBytes: 1024,
      readIdleTimeoutMs: 50,
      ...(raw ? { endpoint: "/_matrix/media/v3/download/example/id" } : {}),
    });
    const rejection = expect(request).rejects.toThrow(
      `${raw ? "Matrix media download" : "Matrix JSON response"} stalled: no data received for 50ms`,
    );
    await vi.advanceTimersByTimeAsync(60);
    await rejection;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  vi.unstubAllGlobals();
  clearTestUndiciRuntimeDepsOverride();
});
afterEach(clearTestUndiciRuntimeDepsOverride);

describe("performMatrixRequest", () => {
  it("loads a profile through the real SDK default guarded fetch and closes the client", async () => {
    const { MatrixClient } = await import("../sdk.js");
    const { resolveRuntimeMatrixClientWithReadiness } = await import("../client-bootstrap.js");
    const profile = { displayname: "Matrix loopback fixture" };
    await withJsonServer(profile, async (url, requests) => {
      const client = new MatrixClient(`${url}/matrix-proxy`, "fixture-token", {
        encryption: false,
        autoBootstrapCrypto: false,
        ssrfPolicy: { allowPrivateNetwork: true },
      });

      try {
        const resolved = await resolveRuntimeMatrixClientWithReadiness({
          client,
          readiness: "none",
        });
        await expect(resolved.client.getUserProfile("@fixture:example.org")).resolves.toEqual(
          profile,
        );
        expect(requests).toEqual([
          {
            url: "/matrix-proxy/_matrix/client/v3/profile/%40fixture%3Aexample.org",
            authorization: "Bearer fixture-token",
          },
        ]);
      } finally {
        await client.stopWithoutPersist();
      }
    });
  });

  it("ends SDK requests as AbortError once the client generation stops, so the SDK never retries them", async () => {
    const { MatrixClient } = await import("../sdk.js");
    let requestReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      requestReceived = resolve;
    });
    // A homeserver that never answers, like a slow one during account startup.
    await withServer(requestReceived, async (url) => {
      const client = new MatrixClient(url, "fixture-token", {
        encryption: false,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const inFlight = client
        .getUserProfile("@fixture:example.org")
        .catch((error: unknown) => error);
      await received;
      client.abortPendingRequests();
      const afterStop = await client
        .getUserProfile("@fixture:example.org")
        .catch((error: unknown) => error);

      // matrix-js-sdk retries connection errors for about 30 s, but not AbortError.
      for (const error of [await inFlight, afterStop]) {
        expect(error).toMatchObject({ name: "AbortError" });
        expect(calculateRetryBackoff(error, 1, true)).toBe(-1);
      }
      // A request rejected before dispatch keeps its proven-unsent custody.
      expect(afterStop).toBeInstanceOf(PlatformMessageNotDispatchedError);
      await client.stopWithoutPersist();
    });
  });

  it("preserves an encoded nested proxy prefix through the real HTTP transport", async () => {
    await withJsonServer({ user_id: "@bot:example.org" }, async (url, requests) => {
      const result = await requestMatrix({
        homeserver: `${url}/proxy%20base/tenant/`,
        accessToken: "test-token",
        qs: { via: "proxy path" },
      });

      expect(result.response.status).toBe(200);
      expect(JSON.parse(result.text)).toEqual({ user_id: "@bot:example.org" });
      expect(requests).toEqual([
        {
          url: "/proxy%20base/tenant/_matrix/client/v3/account/whoami?via=proxy+path",
          authorization: "Bearer test-token",
        },
      ]);
    });
  });

  it("rejects malformed raw content-length before buffering the body", async () => {
    const response = new Response(null, { headers: { "content-length": "0x3" } });
    const arrayBuffer = vi.spyOn(response, "arrayBuffer");
    stubRuntimeFetch(vi.fn(async () => response));

    await expect(
      requestMatrix({
        endpoint: "/_matrix/media/v3/download/example/id",
        raw: true,
        maxBytes: 1024,
      }),
    ).rejects.toThrow("invalid content-length header: 0x3");
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "uses the correct idle-timeout error for raw=%s",
    expectIdleTimeout,
    5_000,
  );

  it("uses undici runtime fetch for pinned Matrix requests so the dispatcher stays bound", async () => {
    let ambientFetchCalls = 0;
    vi.stubGlobal("fetch", (async () => {
      ambientFetchCalls += 1;
      throw new Error("expected pinned Matrix requests to avoid ambient fetch");
    }) as typeof fetch);
    const runtimeFetch = stubResponse('{"ok":true}', { "content-type": "application/json" });

    const result = await requestMatrix({});

    expect(result.text).toBe('{"ok":true}');
    expect(ambientFetchCalls).toBe(0);
    expect(runtimeFetch).toHaveBeenCalledTimes(1);
    const dispatcher = (
      runtimeFetch.mock.calls.at(0)?.[1] as RequestInit & { dispatcher?: unknown }
    )?.dispatcher;
    expect((dispatcher as { constructor?: { name?: string } } | undefined)?.constructor?.name).toBe(
      "MockAgent",
    );
  });

  it("rejects oversized JSON responses via content-length before buffering the body", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    stubResponse(stream, {
      "content-type": "application/json",
      "content-length": String(16 * 1024 * 1024),
    });

    await expect(requestMatrix({ maxBytes: 1024 })).rejects.toThrow(
      "Matrix JSON response exceeds configured size limit",
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("real HTTP server: rejects with MatrixMediaSizeLimitError when server declares over-cap Content-Length and maxBytes is omitted", async () => {
    const overCapBytes = 64 * 1024 * 1024 + 1;

    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-length": String(overCapBytes) });
        res.write(Buffer.alloc(1));
      },
      async (url) => {
        await expect(
          requestMatrix({
            homeserver: url,
            endpoint: "/_matrix/media/v3/download/example/id",
            timeoutMs: 10_000,
            raw: true,
          }),
        ).rejects.toBeInstanceOf(MatrixMediaSizeLimitError);
      },
    );
  });
});

describe("createMatrixGuardedFetch", () => {
  it.each(["not-a-url", ""])("rejects malformed URL %j before fetching", async (url) => {
    const runtimeFetch = vi.fn<typeof fetch>();
    stubRuntimeFetch(runtimeFetch);
    await expect(createMatrixGuardedFetch({})(url)).rejects.toBeInstanceOf(TypeError);
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("preserves redirect success when the discarded body fails to cancel", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    const cancel = vi.fn(() => {
      throw new Error("cancel failed");
    });
    const runtimeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new ReadableStream<Uint8Array>({ cancel }), {
          status: 302,
          headers: { location: "/final" },
        }),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    stubRuntimeFetch(runtimeFetch);
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const response = await guardedFetch()("http://127.0.0.1:8008/start");

      await expect(response.json()).resolves.toEqual({});
      expect(runtimeFetch).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenCalledOnce();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandledRejections).toStrictEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      expect(process.listeners("unhandledRejection")).not.toContain(onUnhandledRejection);
    }
  });

  it("rejects and cancels SDK responses above the declared size limit", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    stubResponse(stream, { "content-length": String(64 * 1024 * 1024 + 1) });

    await expect(guardedFetch()("http://127.0.0.1:8008/_matrix/client/v3/sync")).rejects.toThrow(
      "Matrix SDK response exceeds size limit (67108865 bytes > 67108864 bytes)",
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ["POST", "keys/query"],
    ["POST", "keys/upload"],
    ["PUT", "sendToDevice/m.room.encrypted/txn"],
    ["PUT", "rooms/!room:example.org/send/m.room.encrypted/txn"],
  ])("keeps the %s %s response when one sender cancels after dispatch", async (method, path) => {
    const sender = new AbortController();
    const fetch = createMatrixGuardedFetch({
      ssrfPolicy: { allowPrivateNetwork: true },
      captureSendCurrentness: () => () => sender.signal.throwIfAborted(),
      captureSendSignal: () => sender.signal,
    });
    stubRuntimeFetch(async (_url, init) => {
      sender.abort();
      init?.signal?.throwIfAborted();
      return Response.json({ ok: true });
    });

    const response = await fetch(`http://127.0.0.1:8008/_matrix/client/v3/${path}`, { method });
    expect(await response.json()).toEqual({ ok: true });
  });

  it("strips the SDK's state_after opt-in without dropping the sync filter or timeout", async () => {
    const runtimeFetch = stubResponse("{}", { "content-type": "application/json" });
    runtimeFetch.mockResolvedValueOnce(Response.json({ filter_id: "abc" }));
    const client = createClient({
      baseUrl: "http://127.0.0.1:8008",
      userId: "@user:example.org",
      accessToken: "fixture-token",
      fetchFn: guardedFetch(),
    });

    try {
      await client.syncLeftRooms();
      const syncUrl = runtimeFetch.mock.lastCall?.[0];
      expect.assert(typeof syncUrl === "string");
      const url = new URL(syncUrl);
      expect(url.pathname).toBe("/_matrix/client/v3/sync");
      expect(Object.fromEntries(url.searchParams)).toEqual({ filter: "abc", timeout: "0" });
    } finally {
      client.stopClient();
    }
  });
});

describe("matrix transport streaming OOM guard — real HTTP server without Content-Length", () => {
  it("rejects oversized streaming raw response before fully buffering 20 MiB (OOM guard)", async () => {
    const CHUNK = Buffer.alloc(1024 * 1024, 0x61);
    const TOTAL_CHUNKS = 20;
    let chunksWritten = 0;

    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        let sent = 0;
        let closed = false;
        res.on("close", () => {
          closed = true;
        });
        const sendChunk = () => {
          if (closed) {
            return;
          }
          if (sent >= TOTAL_CHUNKS) {
            res.end();
            return;
          }
          sent++;
          chunksWritten++;
          const ok = res.write(CHUNK);
          const scheduleNextChunk = () => {
            setTimeout(sendChunk, 5);
          };
          if (ok) {
            scheduleNextChunk();
          } else {
            res.once("drain", scheduleNextChunk);
          }
        };
        sendChunk();
      },
      async (url) => {
        await expect(
          requestMatrix({
            homeserver: url,
            endpoint: "/_matrix/media/v3/download/example/id",
            timeoutMs: 30_000,
            raw: true,
            maxBytes: 16 * 1024 * 1024,
          }),
        ).rejects.toBeInstanceOf(MatrixMediaSizeLimitError);
        expect(chunksWritten).toBeLessThan(TOTAL_CHUNKS);
      },
    );
  }, 30_000);
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallGatewayOptions, GatewayRequestFunction } from "./call-options.js";
import { createGatewayRequestSession } from "./call-session.js";
import { GatewayClientRequestError } from "./client.js";
import {
  GatewayTransportError,
  isGatewayTransportError,
  isGatewayTransportTimeoutError,
} from "./transport-error.js";

const callGatewayMock = vi.hoisted(() => vi.fn<(opts: CallGatewayOptions) => Promise<unknown>>());

vi.mock("./call.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./call.js")>();
  return {
    ...actual,
    callGateway: callGatewayMock,
  };
});

function createTransportCloseError(code = 1006, reason = "connection lost") {
  return new GatewayTransportError({
    kind: "closed",
    code,
    reason,
    requestDispatched: true,
    connectionDetails: {
      url: "ws://127.0.0.1:18789",
      urlSource: "local loopback",
      message: "local loopback",
    },
  });
}

function setupMockConnection(options?: {
  firstResult?: unknown;
  sessionRequest?: GatewayRequestFunction;
  onAbortCloseError?: () => Error;
}) {
  const connectionAbort = new AbortController();
  let holdClosed!: () => void;
  let capturedSignal: AbortSignal | undefined;
  let capturedTimeoutMs: number | null | undefined;
  const sessionRequest = vi.fn<GatewayRequestFunction>(
    options?.sessionRequest ?? (async () => ({ ok: true })),
  );
  const dropped = Promise.withResolvers<void>();
  let rejectCall!: (error: unknown) => void;
  let resolveCall!: (value: unknown) => void;
  const callPromise = new Promise<unknown>((resolve, reject) => {
    resolveCall = resolve;
    rejectCall = reject;
  });

  const abortConnection = (error?: Error) => {
    if (!connectionAbort.signal.aborted) {
      connectionAbort.abort();
    }
    if (error) {
      rejectCall(error);
    } else {
      resolveCall(options?.firstResult ?? { step: 1 });
    }
  };

  callGatewayMock.mockImplementationOnce(async (opts) => {
    capturedSignal = opts.signal;
    capturedTimeoutMs = opts.timeoutMs;
    const onCallerAbort = () => {
      if (!connectionAbort.signal.aborted) {
        connectionAbort.abort();
      }
      rejectCall(options?.onAbortCloseError?.() ?? new Error("aborted"));
    };
    opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
    callPromise.then(
      () => {
        opts.signal?.removeEventListener("abort", onCallerAbort);
      },
      () => {
        opts.signal?.removeEventListener("abort", onCallerAbort);
      },
    );
    const firstResult = options?.firstResult ?? { step: 1 };
    const hold = opts.onResponse?.(sessionRequest, connectionAbort.signal, firstResult);
    holdClosed = () => {
      abortConnection();
    };
    void Promise.resolve(hold).then(() => {
      dropped.resolve();
      if (!connectionAbort.signal.aborted) {
        resolveCall(firstResult);
      }
    });
    return await callPromise;
  });

  return {
    connectionAbort,
    sessionRequest,
    dropped: dropped.promise,
    getCapturedSignal: () => capturedSignal,
    getCapturedTimeoutMs: () => capturedTimeoutMs,
    dropFromServer: (error?: Error) => abortConnection(error),
    releaseCleanly: () => holdClosed(),
  };
}

describe("createGatewayRequestSession", () => {
  beforeEach(() => {
    callGatewayMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses one connection across sequential requests with timeoutMs: null", async () => {
    const conn = setupMockConnection({
      firstResult: { seq: 1 },
      sessionRequest: async (_method, _params, opts) => {
        expect(opts?.timeoutMs).toBeNull();
        return { seq: 2 };
      },
    });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });

    expect(await session.request("update.runs.get", { runId: "r1" }, { timeoutMs: 5_000 })).toEqual(
      { seq: 1 },
    );
    expect(await session.request("update.runs.get", { runId: "r1" }, { timeoutMs: 5_000 })).toEqual(
      { seq: 2 },
    );

    expect(callGatewayMock).toHaveBeenCalledTimes(1);
    expect(conn.getCapturedTimeoutMs()).toBeNull();
    expect(conn.sessionRequest).toHaveBeenCalledTimes(1);

    expect(await session.close()).toBeUndefined();
    expect(await session.close()).toBeUndefined();
  });

  it("returns directly when callGateway skips onResponse", async () => {
    callGatewayMock.mockResolvedValueOnce({ direct: true });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });

    expect(await session.request("status")).toEqual({ direct: true });
    expect(await session.close()).toBeUndefined();
  });

  it("keeps the socket open for GatewayClientRequestError while healthy and preserves it on close", async () => {
    const rpcError = new GatewayClientRequestError({
      code: "UNAVAILABLE",
      retryable: true,
      message: "Gateway websocket admission closed",
    });
    const conn = setupMockConnection({
      sessionRequest: async () => {
        throw rpcError;
      },
    });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    await session.request("poll");

    await expect(session.request("poll")).rejects.toBe(rpcError);
    expect(callGatewayMock).toHaveBeenCalledTimes(1);

    conn.sessionRequest.mockImplementationOnce(async () => {
      conn.dropFromServer(createTransportCloseError());
      throw rpcError;
    });
    await expect(session.request("poll")).rejects.toBe(rpcError);
    await conn.dropped;

    setupMockConnection({ firstResult: { reconnected: true } });
    expect(await session.request("poll")).toEqual({ reconnected: true });
    expect(callGatewayMock).toHaveBeenCalledTimes(2);
    await session.close();
  });

  it("maps plain socket close errors on reused requests to the real closeError", async () => {
    const closeError = createTransportCloseError(1012, "restarting");
    const conn = setupMockConnection({
      sessionRequest: async () => {
        conn.dropFromServer(closeError);
        throw new Error("gateway closed (1012): restarting");
      },
    });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    await session.request("poll");

    let caught: unknown;
    try {
      await session.request("poll");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(closeError);
    expect(isGatewayTransportError(caught)).toBe(true);
  });

  it("wraps gateway not connected as GatewayTransportError when drop wins the race before onClose", async () => {
    const conn = setupMockConnection({
      sessionRequest: async () => {
        throw new Error("gateway not connected");
      },
    });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    await session.request("poll");

    let caught: unknown;
    try {
      await session.request("poll");
    } catch (error) {
      caught = error;
    }
    await conn.dropped;
    expect(isGatewayTransportError(caught)).toBe(true);
    expect(caught).toMatchObject({
      kind: "closed",
      message: "gateway not connected",
      requestDispatched: false,
    });
  });

  it("clears idle connections when the server closes without unhandled rejections and reconnects", async () => {
    const conn = setupMockConnection({ firstResult: { seq: 1 } });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    expect(await session.request("poll")).toEqual({ seq: 1 });

    conn.dropFromServer(createTransportCloseError());
    await conn.dropped;
    await Promise.resolve();

    setupMockConnection({ firstResult: { seq: 2 } });
    expect(await session.request("poll")).toEqual({ seq: 2 });
    expect(callGatewayMock).toHaveBeenCalledTimes(2);
    await session.close();
  });

  it("does not deadlock when close fires in the same tick as the initial response", async () => {
    const closeError = createTransportCloseError();
    let onResponseDone = false;
    callGatewayMock.mockImplementationOnce(async (opts) => {
      const connectionAbort = new AbortController();
      const responseWork = Promise.resolve().then(async () => {
        await opts.onResponse?.(vi.fn(), connectionAbort.signal, { ok: "first" });
        onResponseDone = true;
      });
      connectionAbort.abort();
      await responseWork;
      throw closeError;
    });

    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    expect(await session.request("poll")).toEqual({ ok: "first" });
    expect(onResponseDone).toBe(true);

    setupMockConnection({ firstResult: { ok: "second" } });
    expect(await session.request("poll")).toEqual({ ok: "second" });
    expect(callGatewayMock).toHaveBeenCalledTimes(2);
    await session.close();
  });

  it("maps per-request timeouts on connect and reused paths and clears the first timer on response", async () => {
    vi.useFakeTimers();

    const first = setupMockConnection({ firstResult: { seq: 1 } });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    expect(await session.request("poll", undefined, { timeoutMs: 100 })).toEqual({ seq: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(first.getCapturedSignal()?.aborted).toBe(false);

    first.sessionRequest.mockImplementationOnce(
      async (_method, _params, opts) =>
        await new Promise((_, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => reject(opts.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        }),
    );
    const hungReused = session.request("poll", undefined, { timeoutMs: 100 });
    const reusedCaught = hungReused.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const reusedError = await reusedCaught;
    expect(reusedError).toBeInstanceOf(Error);
    expect((reusedError as Error).message).toBe("gateway timeout after 100ms");
    expect(isGatewayTransportTimeoutError(reusedError)).toBe(true);
    await first.dropped;

    callGatewayMock.mockImplementationOnce(
      async (opts) =>
        await new Promise((_, reject) => {
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const hungConnect = session.request("poll", undefined, { timeoutMs: 250 });
    const connectCaught = hungConnect.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(250);
    const connectError = await connectCaught;
    expect(connectError).toBeInstanceOf(Error);
    expect((connectError as Error).message).toBe("gateway timeout after 250ms");
    expect(isGatewayTransportTimeoutError(connectError)).toBe(true);
  });

  it("checks abort signals and assertDispatchCurrent before dispatch without masking errors", async () => {
    const baseAbort = new AbortController();
    const callerAbort = new AbortController();
    const dispatchError = new Error("budget expired");
    const assertDispatchCurrent = vi.fn(() => {
      throw dispatchError;
    });
    const session = createGatewayRequestSession({
      url: "ws://127.0.0.1:18789",
      signal: baseAbort.signal,
      assertDispatchCurrent,
    });

    await expect(session.request("poll", undefined, { signal: callerAbort.signal })).rejects.toBe(
      dispatchError,
    );
    expect(callGatewayMock).not.toHaveBeenCalled();

    const callerReason = new Error("caller stopped");
    callerAbort.abort(callerReason);
    await expect(session.request("poll", undefined, { signal: callerAbort.signal })).rejects.toBe(
      callerReason,
    );

    const baseReason = new Error("base stopped");
    baseAbort.abort(baseReason);
    await expect(session.request("poll")).rejects.toBe(baseReason);
    expect(assertDispatchCurrent).toHaveBeenCalledTimes(1);
  });

  it("removes abort listeners across connect, reused requests, and close", async () => {
    const baseAbort = new AbortController();
    const callerAbort = new AbortController();
    const baseAdd = vi.spyOn(baseAbort.signal, "addEventListener");
    const baseRemove = vi.spyOn(baseAbort.signal, "removeEventListener");
    const callerAdd = vi.spyOn(callerAbort.signal, "addEventListener");
    const callerRemove = vi.spyOn(callerAbort.signal, "removeEventListener");

    const conn = setupMockConnection({
      firstResult: { seq: 1 },
      sessionRequest: async (_method, _params, opts) =>
        await new Promise((_, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    });
    const session = createGatewayRequestSession({
      url: "ws://127.0.0.1:18789",
      signal: baseAbort.signal,
    });

    await session.request("poll", undefined, { signal: callerAbort.signal });
    const callerReason = new Error("stop poll");
    const pending = session.request("poll", undefined, { signal: callerAbort.signal });
    callerAbort.abort(callerReason);
    await expect(pending).rejects.toBe(callerReason);
    await conn.dropped;
    await session.close();
    await Promise.resolve();

    expect(baseRemove.mock.calls.length).toBe(baseAdd.mock.calls.length);
    expect(callerRemove.mock.calls.length).toBe(callerAdd.mock.calls.length);
  });

  it("waits for shutdown when close() runs while closing or connecting", async () => {
    const baseAbort = new AbortController();
    const finishClosing = Promise.withResolvers<void>();
    const connAbortSeen = Promise.withResolvers<void>();
    const onResponseStarted = Promise.withResolvers<void>();
    const session = createGatewayRequestSession({
      url: "ws://127.0.0.1:18789",
      signal: baseAbort.signal,
    });

    callGatewayMock.mockImplementationOnce(async (opts) => {
      const connectionAbort = new AbortController();
      const hold = opts.onResponse?.(async () => ({ ok: true }), connectionAbort.signal, {
        ok: true,
      });
      opts.signal?.addEventListener(
        "abort",
        () => {
          connAbortSeen.resolve();
          connectionAbort.abort();
        },
        { once: true },
      );
      await hold;
      await finishClosing.promise;
      return { ok: true };
    });

    await session.request("poll");
    baseAbort.abort(new Error("sigterm"));
    await connAbortSeen.promise;

    let closeResolved = false;
    const closePromise = session.close().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    finishClosing.resolve();
    await closePromise;
    expect(closeResolved).toBe(true);

    // Concurrent close() during an in-flight connect aborts it and waits for shutdown.
    const finishConnectClose = Promise.withResolvers<void>();
    const connectSession = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    callGatewayMock.mockImplementationOnce(async (opts) => {
      onResponseStarted.resolve();
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      await opts.onResponse?.(async () => ({ late: true }), opts.signal!, { late: true });
      await finishConnectClose.promise;
      return { late: true };
    });

    const firstCall = connectSession.request("poll");
    await onResponseStarted.promise;
    let connectCloseResolved = false;
    const connectClosePromise = connectSession.close().then(() => {
      connectCloseResolved = true;
    });
    await Promise.resolve();
    expect(connectCloseResolved).toBe(false);
    finishConnectClose.resolve();
    await connectClosePromise;
    expect(connectCloseResolved).toBe(true);
    await firstCall;
    await expect(connectSession.request("poll")).rejects.toThrow("gateway client stopped");
  });

  it("keeps healthy sockets open and unmasked on non-transport reused errors", async () => {
    const conn = setupMockConnection({
      firstResult: { seq: 1 },
      sessionRequest: async () => {
        throw new TypeError("Do not know how to serialize a BigInt");
      },
    });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    await session.request("poll");

    await expect(session.request("poll")).rejects.toThrow(TypeError);
    expect(conn.dropped).toBeDefined();
    expect(conn.sessionRequest).toHaveBeenCalledTimes(1);
    conn.sessionRequest.mockResolvedValueOnce({ seq: 2 });
    await expect(session.request("poll")).resolves.toEqual({ seq: 2 });
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("preserves close code and reason for plain disconnect errors and cleans up on sync throws", async () => {
    const conn = setupMockConnection({
      firstResult: { seq: 1 },
      sessionRequest: async () => {
        throw new Error("gateway closed (1008): policy violation");
      },
    });
    const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
    await session.request("poll");
    await expect(session.request("poll")).rejects.toMatchObject({
      name: "GatewayTransportError",
      kind: "closed",
      code: 1008,
      reason: "policy violation",
      requestDispatched: true,
    });
    await conn.dropped;

    const conn2 = setupMockConnection({
      firstResult: { seq: 1 },
      sessionRequest: async () => {
        throw new Error("gateway client stopped");
      },
    });
    await session.request("poll");
    await expect(session.request("poll")).rejects.toMatchObject({
      name: "GatewayTransportError",
      kind: "closed",
      reason: "gateway client stopped",
      requestDispatched: true,
    });
    await conn2.dropped;

    const baseAbort = new AbortController();
    const baseAdd = vi.spyOn(baseAbort.signal, "addEventListener");
    const baseRemove = vi.spyOn(baseAbort.signal, "removeEventListener");
    const syncSession = createGatewayRequestSession({
      url: "ws://127.0.0.1:18789",
      signal: baseAbort.signal,
    });
    callGatewayMock.mockImplementationOnce(() => {
      throw new Error("sync boom");
    });
    await expect(syncSession.request("poll")).rejects.toThrow("sync boom");
    expect(baseRemove.mock.calls.length).toBe(baseAdd.mock.calls.length);
  });

  it("normalizes fractional and non-finite timeoutMs values", async () => {
    vi.useFakeTimers();
    try {
      callGatewayMock.mockImplementationOnce(
        async (opts) =>
          await new Promise((_, reject) => {
            opts.signal?.addEventListener("abort", () => reject(opts.signal?.reason), {
              once: true,
            });
          }),
      );
      const session = createGatewayRequestSession({ url: "ws://127.0.0.1:18789" });
      const pending = session.request("poll", undefined, { timeoutMs: 12.5 });
      const assertion = expect(pending).rejects.toThrow("gateway timeout after 13ms");
      await vi.advanceTimersByTimeAsync(13);
      await assertion;

      let aborted = false;
      callGatewayMock.mockImplementationOnce(async (opts) => {
        opts.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
        return { ok: true };
      });
      const infPending = session.request("poll", undefined, {
        timeoutMs: Number.POSITIVE_INFINITY,
      });
      await vi.advanceTimersByTimeAsync(50);
      await expect(infPending).resolves.toEqual({ ok: true });
      expect(aborted).toBe(false);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

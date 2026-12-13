/** @vitest-environment node */
import { getEventListeners } from "node:events";
import { DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserGatewaySocket } from "./gateway-browser-socket.ts";

type MockSocketEvent = { code?: number; data?: unknown; reason?: string };

const sockets: MockWebSocket[] = [];

class MockWebSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly close = vi.fn((code?: number, _reason?: string) => {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException("invalid code", "InvalidAccessError");
    }
  });
  readyState = 0;

  constructor(_url: string) {
    super();
    sockets.push(this);
  }

  send(_data: string) {}

  emit(type: string, event: MockSocketEvent = {}) {
    this.dispatchEvent(Object.assign(new Event(type), event));
  }
}

describe("createBrowserGatewaySocket", () => {
  let socket: MockWebSocket;
  const handlers = { open: vi.fn(), message: vi.fn(), close: vi.fn(), error: vi.fn() };
  let socketAdapter: ReturnType<typeof createBrowserGatewaySocket>;
  const timeoutReason = `gateway websocket opening timed out after ${DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS}ms`;
  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    vi.stubGlobal("WebSocket", MockWebSocket);
    Object.values(handlers).forEach((handler) => handler.mockReset());
    socketAdapter = createBrowserGatewaySocket("wss://gateway.example", handlers);
    const created = sockets[0];
    if (!created) {
      throw new Error("expected a websocket instance");
    }
    socket = created;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("closes a websocket that never finishes opening", async () => {
    await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS);

    expect(handlers.error).toHaveBeenCalledExactlyOnceWith(new Error(timeoutReason));
    expect(socket.close).toHaveBeenCalledOnce();
    expect(handlers.close).toHaveBeenCalledExactlyOnceWith(1006, timeoutReason);

    socket.emit("error");
    socket.emit("open");
    socket.emit("message", { data: "late message" });
    socket.emit("close", { code: 1006, reason: "" });
    expect(handlers.error).toHaveBeenCalledOnce();
    expect(handlers.close).toHaveBeenCalledOnce();
    expect(handlers.open).not.toHaveBeenCalled();
    expect(handlers.message).not.toHaveBeenCalled();
  });

  it("retains the opening deadline when an error has no close event", async () => {
    socket.emit("error");
    socket.emit("error");
    expect(handlers.error).toHaveBeenCalledExactlyOnceWith(new Error("websocket error"));
    await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS - 1);
    expect(handlers.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(handlers.close).toHaveBeenCalledExactlyOnceWith(1006, timeoutReason);
    expect(handlers.error).toHaveBeenCalledTimes(1);
  });

  it.each(["throw", "synchronous close"])(
    "retires the opening socket exactly once when native close outcome is %s",
    async (outcome) => {
      const error = new Error("native close failed");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        throw new Error("diagnostic failed");
      });
      try {
        socket.close.mockImplementation(() => {
          if (outcome === "throw") {
            throw error;
          }
          socket.emit("close", { code: 1006, reason: "native close" });
        });
        socket.emit("error");
        await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS);
        expect(socket.close).toHaveBeenCalledTimes(1);
        expect(handlers.close).toHaveBeenCalledExactlyOnceWith(
          1006,
          outcome === "throw" ? timeoutReason : "native close",
        );
        for (const type of ["open", "message", "error", "close"]) {
          expect(getEventListeners(socket, type)).toHaveLength(0);
        }
        expect(warn).toHaveBeenCalledTimes(outcome === "throw" ? 1 : 0);
        expect(handlers.error).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("preserves a remote native close code and reason", async () => {
    socket.emit("close", { code: 1006, reason: "gateway supplied a close reason" });
    await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS);

    expect(handlers.close).toHaveBeenCalledExactlyOnceWith(1006, "gateway supplied a close reason");
    expect(socket.close).not.toHaveBeenCalled();
  });

  it.each(["open", "remote-close-after-error", "client-close"])(
    "clears the opening deadline after %s",
    async (cause) => {
      if (cause === "open") {
        socket.readyState = MockWebSocket.OPEN;
        socket.emit("open");
      } else if (cause === "remote-close-after-error") {
        socket.emit("error");
        socket.emit("close", { code: 1006, reason: "" });
      } else {
        socketAdapter.close(1000, "stopped");
      }
      await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS);
      expect(handlers.error.mock.calls).toEqual(
        cause === "remote-close-after-error" ? [[new Error("websocket error")]] : [],
      );
      if (cause === "remote-close-after-error") {
        expect(handlers.close).toHaveBeenCalledWith(1006, "");
      }
      if (cause === "client-close") {
        expect(socket.close).toHaveBeenCalledWith(1000, "stopped");
        socket.emit("close", { code: 1000, reason: "stopped" });
        expect(handlers.close).toHaveBeenCalledWith(1000, "stopped");
      } else {
        expect(socket.close).not.toHaveBeenCalled();
      }
      if (cause === "open") {
        expect(handlers.open).toHaveBeenCalledOnce();
      }
    },
  );

  it("retires native listeners before delivering terminal close", () => {
    let retained: string[] | undefined;
    handlers.close.mockImplementation(() => {
      retained = ["open", "message", "close", "error"].filter(
        (type) => getEventListeners(socket, type).length > 0,
      );
    });

    socket.emit("close", { code: 1000, reason: "stopped" });

    expect(retained).toEqual([]);
  });

  it.each([
    { code: 4000, nativeCode: 4000, reason: "reconnect" },
    { code: 1008, nativeCode: 4008, reason: "connect failed" },
    { code: undefined, nativeCode: undefined, reason: undefined },
  ])(
    "retires a local close immediately and exactly once ($code)",
    ({ code, nativeCode, reason }) => {
      socket.readyState = MockWebSocket.OPEN;
      socket.emit("open");
      handlers.open.mockClear();
      handlers.close.mockImplementation(() => {
        expect(
          ["open", "message", "close", "error"].flatMap((type) => getEventListeners(socket, type)),
        ).toEqual([]);
        // A terminal callback may synchronously ask to close the abandoned adapter again.
        socketAdapter.close(4000, "again");
      });

      socketAdapter.close(code, reason);

      expect(socket.close).toHaveBeenCalledExactlyOnceWith(nativeCode, reason);
      expect(handlers.close).toHaveBeenCalledExactlyOnceWith(code ?? 1000, reason ?? "");
      expect(socketAdapter.isOpen()).toBe(false);

      socket.emit("close", { code: 1006, reason: "late close" });
      socket.emit("message", { data: "late message" });
      socket.emit("error");
      socket.emit("open");
      expect(handlers.close).toHaveBeenCalledOnce();
      expect(handlers.message).not.toHaveBeenCalled();
      expect(handlers.error).not.toHaveBeenCalled();
      expect(handlers.open).not.toHaveBeenCalled();
    },
  );
});

describe("createBrowserGatewaySocket with an embedder transport", () => {
  beforeEach(() => {
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the embedder's socket for URLs it carries and the browser socket otherwise", () => {
    vi.stubGlobal("document", {
      documentElement: {
        getAttribute: (name: string) => (name === "data-openclaw-id-enabled" ? "true" : ""),
      },
    });
    sockets.length = 0;
    vi.stubGlobal("WebSocket", MockWebSocket);
    const carried = new MockWebSocket("wss://claw.example/");
    sockets.length = 0;
    const createWebSocket = vi.fn((url: string) =>
      url.startsWith("wss://claw.example") ? (carried as unknown as WebSocket) : undefined,
    );
    vi.stubGlobal("__openclawTransport", { createWebSocket });
    const handlers = { open: vi.fn(), message: vi.fn(), close: vi.fn(), error: vi.fn() };

    createBrowserGatewaySocket("wss://claw.example/", handlers);
    expect(createWebSocket).toHaveBeenCalledWith("wss://claw.example/");
    expect(sockets).toHaveLength(0);

    createBrowserGatewaySocket("wss://other.example/", handlers);
    expect(sockets).toHaveLength(1);
  });
  it.each([undefined, false])("ignores a stale embedder while ID is %s", (openclawIdEnabled) => {
    vi.stubGlobal("document", {
      documentElement: {
        getAttribute: (name: string) =>
          name === "data-openclaw-id-enabled" ? (openclawIdEnabled === false ? "false" : null) : "",
      },
    });
    sockets.length = 0;
    vi.stubGlobal("WebSocket", MockWebSocket);
    const createWebSocket = vi.fn();
    vi.stubGlobal("__openclawTransport", { createWebSocket });
    createBrowserGatewaySocket("ws://127.0.0.1:19872/", {
      open: vi.fn(),
      message: vi.fn(),
      close: vi.fn(),
      error: vi.fn(),
    });
    expect(createWebSocket).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  });
});

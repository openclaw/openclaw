import { Socket } from "node:net";
import { expect, expectTypeOf, it, vi } from "vitest";
import { startWebSocketKeepalive, type WebSocketKeepaliveSocket } from "./websocket-runtime.js";

expectTypeOf<Parameters<WebSocketKeepaliveSocket["ping"]>[0]>().toEqualTypeOf<undefined>();
expectTypeOf<Parameters<WebSocketKeepaliveSocket["on"]>[0]>().toEqualTypeOf<"pong">();
expectTypeOf<Parameters<WebSocketKeepaliveSocket["off"]>[0]>().toEqualTypeOf<"pong" | "close">();

it.each([undefined, { controlUiOperator: false, uploadGrace: true }] as const)(
  "keeps legacy adapters on empty pings and pong/close listeners (options: %j)",
  (options) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const listeners = new Map<"pong" | "close", () => void>();
    const socket = {
      readyState: 1,
      bufferedAmount: 12,
      ping: vi.fn((data?: undefined, mask?: undefined, callback?: (error?: Error) => void) => {
        expect(data).toBeUndefined();
        expect(mask).toBeUndefined();
        callback?.();
      }),
      on: (event: "pong", listener: () => void) => {
        expect(event).toBe("pong");
        listeners.set(event, listener);
      },
      off: (event: "pong" | "close", listener: () => void) => {
        expect(listener).toBe(listeners.get(event));
        listeners.delete(event);
      },
      once: (event: "close", listener: () => void) => {
        expect(event).toBe("close");
        listeners.set(event, listener);
      },
      terminate: vi.fn(),
    } satisfies WebSocketKeepaliveSocket;
    const missed = vi.fn();
    const receivingSocket = Object.defineProperty(new Socket(), "bytesRead", {
      get: () => performance.now(),
    });
    const stop = options
      ? startWebSocketKeepalive(socket, missed, receivingSocket, options)
      : startWebSocketKeepalive(socket, missed);
    try {
      vi.advanceTimersByTime(25_000);
      expect(socket.ping).toHaveBeenCalledTimes(1);
      listeners.get("pong")?.();
      vi.advanceTimersByTime(49_999);
      expect(socket.ping).toHaveBeenCalledTimes(2);
      expect(missed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(missed).toHaveBeenCalledExactlyOnceWith({
        pingWriteState: "completed",
        lastPongAgeMs: 50_000,
        bufferedBytes: 12,
      });
      listeners.get("close")?.();
      expect(listeners.size).toBe(0);
      vi.advanceTimersByTime(25_000);
      expect(missed).toHaveBeenCalledTimes(1);
      expect(socket.terminate).not.toHaveBeenCalled();
    } finally {
      if (listeners.size) {
        stop();
      }
      vi.useRealTimers();
    }
  },
);

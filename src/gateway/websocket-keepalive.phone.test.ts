import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { startWebSocketKeepalive } from "./websocket-keepalive.js";

it.each(["matching pong", "empty pong", "mismatched pong", "message and ping"] as const)(
  "only a pong for the outstanding ping satisfies a browser heartbeat: %s",
  (inbound) => {
    vi.useFakeTimers();
    let sent: Buffer | undefined;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      ping: (data?: Buffer, _mask?: undefined, callback?: (error?: Error) => void) => {
        sent = data;
        callback?.();
      },
      terminate: vi.fn(),
    });
    const missed = vi.fn();
    const stop = startWebSocketKeepalive(socket, missed, undefined, { controlUiOperator: true });
    try {
      vi.advanceTimersByTime(100_000);
      expect(sent).toBeDefined();
      if (inbound === "matching pong") {
        socket.emit("pong", sent);
      } else if (inbound === "empty pong") {
        socket.emit("pong", Buffer.alloc(0));
      } else if (inbound === "mismatched pong") {
        socket.emit("pong", Buffer.from([0, 0, 0, 0]));
      } else {
        socket.emit("message");
        socket.emit("ping");
      }
      vi.advanceTimersByTime(4_999);
      expect(missed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(missed).toHaveBeenCalledTimes(
        inbound === "matching pong" || inbound === "empty pong" ? 0 : 1,
      );
    } finally {
      stop();
      vi.useRealTimers();
    }
  },
);

it.each([
  { browser: true, flushAfter: 24_999, deadline: 129_999 },
  { browser: true, flushAfter: undefined, deadline: 50_000 },
  { browser: false, flushAfter: 0, deadline: 50_000 },
])("bounds silent peers: $browser / $flushAfter", ({ browser, flushAfter, deadline }) => {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    ping: (_data?: Buffer, _mask?: undefined, callback?: (error?: Error) => void) => {
      if (flushAfter === 0) {
        callback?.();
      } else if (flushAfter !== undefined) {
        setTimeout(() => callback?.(), flushAfter);
      }
    },
    terminate: vi.fn(),
  });
  const missed = vi.fn();
  const stop = startWebSocketKeepalive(socket, missed, undefined, { controlUiOperator: browser });
  try {
    vi.advanceTimersByTime(deadline - 1);
    expect(missed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(missed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

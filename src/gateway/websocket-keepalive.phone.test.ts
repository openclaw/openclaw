import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { startWebSocketKeepalive } from "./websocket-keepalive.js";

it("keeps a browser operator alive through the 10:36:59 phone silence", () => {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    ping: (_data?: Buffer, _mask?: undefined, callback?: (error?: Error) => void) => callback?.(),
    terminate: vi.fn(),
  });
  const missed = vi.fn();
  const stop = startWebSocketKeepalive(socket, missed, undefined, { controlUiOperator: true });
  try {
    vi.advanceTimersByTime(25_000 + 175);
    socket.emit("pong");
    vi.advanceTimersByTime(2_079);
    socket.emit("message");
    // At t=100s: last pong is 74,825ms old, last message is 72,746ms old.
    vi.advanceTimersByTime(72_746);
    // Model a complete inbound message just after the observed cut, not observed recovery.
    vi.advanceTimersByTime(1);
    socket.emit("message");
    expect(missed).not.toHaveBeenCalled();
  } finally {
    stop();
    vi.useRealTimers();
  }
});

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

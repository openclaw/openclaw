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
      vi.advanceTimersByTime(110_000);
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
  { browser: true, flushAfter: 24_999, deadline: 139_999 },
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

it("lets a queued browser ping flush after 30 seconds of progressing writes", () => {
  vi.useFakeTimers();
  let flush: (() => void) | undefined;
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 1024,
    ping: vi.fn((_data?: Buffer, _mask?: undefined, callback?: (error?: Error) => void) => {
      flush = callback;
    }),
    terminate: vi.fn(),
  });
  const transport = Object.assign(new EventEmitter(), {
    timeout: 0,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    setTimeout(ms: number): void {
      clearTimeout(transport.timer);
      transport.timeout = ms;
      transport.timer = ms ? setTimeout(() => transport.emit("timeout"), ms) : undefined;
    },
  });
  const missed = vi.fn();
  const stop = startWebSocketKeepalive(
    socket,
    missed,
    transport as unknown as Parameters<typeof startWebSocketKeepalive>[2],
    { controlUiOperator: true },
  );
  try {
    vi.advanceTimersByTime(25_000);
    expect(socket.ping).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_000);
    transport.setTimeout(transport.timeout);
    vi.advanceTimersByTime(10_000);
    expect(missed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(flush).toBeDefined();
    flush?.();
    expect(transport.timeout).toBe(0);
    vi.advanceTimersByTime(89_999);
    expect(missed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(missed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pingWriteState: "completed" }),
    );
    vi.advanceTimersByTime(25_000);
    expect(missed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    transport.setTimeout(0);
    vi.useRealTimers();
  }
});

it("waits for an in-flight inbound frame instead of failing the heartbeat", () => {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    ping: vi.fn((_data?: Buffer, _mask?: undefined, callback?: (error?: Error) => void) => {
      callback?.();
    }),
    terminate: vi.fn(),
  });
  const transport = Object.assign(new EventEmitter(), {
    timeout: 0,
    bytesRead: 0,
    setTimeout(): void {},
  });
  const missed = vi.fn();
  const stop = startWebSocketKeepalive(
    socket,
    missed,
    transport as unknown as Parameters<typeof startWebSocketKeepalive>[2],
  );
  try {
    // The peer is still streaming one large frame: every tick makes progress.
    vi.advanceTimersByTime(25_000);
    expect(socket.ping).toHaveBeenCalledTimes(1);
    for (let elapsed = 0; elapsed < 75_000; elapsed += 25_000) {
      transport.bytesRead += 64 * 1024;
      vi.advanceTimersByTime(25_000);
    }
    expect(missed).not.toHaveBeenCalled();

    // The frame stalls: no further bytes, so the bounded grace expires.
    vi.advanceTimersByTime(25_000);
    expect(missed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("still fails a peer that stalls mid-frame before the bounded grace ends", () => {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    ping: (_data?: Buffer, _mask?: undefined, callback?: (error?: Error) => void) => {
      callback?.();
    },
    terminate: vi.fn(),
  });
  const transport = Object.assign(new EventEmitter(), {
    timeout: 0,
    bytesRead: 0,
    setTimeout(): void {},
  });
  const missed = vi.fn();
  const stop = startWebSocketKeepalive(
    socket,
    missed,
    transport as unknown as Parameters<typeof startWebSocketKeepalive>[2],
  );
  try {
    vi.advanceTimersByTime(25_000);
    transport.bytesRead += 4096;
    vi.advanceTimersByTime(25_000);
    expect(missed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(25_000);
    expect(missed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

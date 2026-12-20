import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { expect, it, vi } from "vitest";
import { trackHistoryRpc } from "../../scripts/lib/control-ui-history-rpc.ts";

const sessionKey = "agent:main:history-proof";
const frame = (socket: EventEmitter, event: string, value: unknown) =>
  socket.emit(event, { payload: JSON.stringify(value) });

it("retires only the closed socket's pending reads when a replacement reuses the request ID", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
  });
  const retired = new EventEmitter();
  const current = new EventEmitter();
  page.emit("websocket", retired);
  page.emit("websocket", current);
  const request = {
    id: "same-request-id",
    method: "sessions.messages.subscribe",
    params: { sessionKey, initialHistory: {} },
  };
  frame(retired, "framesent", request);
  frame(current, "framesent", request);
  expect(tracker.inFlight()).toBe(2);

  retired.emit("close");
  expect(tracker.inFlight()).toBe(1);
  expect(tracker.records[0]).toMatchObject({ ok: false, closedAt: expect.any(Number) });
  const response = {
    id: request.id,
    ok: true,
    payload: { initialHistory: { payload: { messages: [{ id: "answer" }] } } },
  };
  frame(retired, "framereceived", response);
  expect(tracker.inFlight()).toBe(1);
  expect(tracker.records[1]?.receivedAt).toBeUndefined();
  frame(current, "framereceived", response);
  expect(tracker.inFlight()).toBe(0);
  expect(tracker.records[0]?.receivedAt).toBeUndefined();
  expect(tracker.records[1]).toMatchObject({ ok: true, messages: 1 });
  current.emit("close");
  expect(tracker.records[1]?.closedAt).toBeUndefined();
  tracker.dispose();
  expect(page.listenerCount("websocket")).toBe(0);
  expect(retired.eventNames()).toEqual([]);
  expect(current.eventNames()).toEqual([]);
});

it("keeps a closed branch request unsuccessful after releasing its live count", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
    trackBranches: true,
  });
  const socket = new EventEmitter();
  page.emit("websocket", socket);
  tracker.setPhase("versions-open");
  frame(socket, "framesent", {
    id: "branch-request",
    method: "sessions.branches.list",
    params: { sessionKey },
  });
  expect(tracker.inFlight()).toBe(1);
  socket.emit("close");
  expect(tracker.inFlight()).toBe(0);
  expect(tracker.records).toEqual([
    expect.objectContaining({
      phase: "versions-open",
      method: "sessions.branches.list",
      ok: false,
      closedAt: expect.any(Number),
    }),
  ]);
  expect(tracker.records[0]?.receivedAt).toBeUndefined();
  tracker.dispose();
});

it("disposes listeners and pending reads without recording an unobserved socket close", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
  });
  const socket = new EventEmitter();
  page.emit("websocket", socket);
  frame(socket, "framesent", {
    id: "pending-history",
    method: "chat.history",
    params: { sessionKey },
  });
  tracker.dispose();
  expect(tracker.inFlight()).toBe(0);
  expect(tracker.records[0]).toMatchObject({ ok: false, disposedAt: expect.any(Number) });
  expect(tracker.records[0]?.closedAt).toBeUndefined();
  expect(page.listenerCount("websocket")).toBe(0);
  expect(socket.eventNames()).toEqual([]);
  tracker.dispose();
});

it("records ordered persistence metadata on its socket without message bodies or unrelated events", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
    traceEvents: true,
  });
  const first = new EventEmitter();
  const second = new EventEmitter();
  page.emit("websocket", first);
  page.emit("websocket", second);
  frame(first, "framereceived", {
    type: "event",
    event: "chat",
    payload: { sessionKey, state: "delta", message: "unrecorded text" },
  });
  frame(first, "framereceived", {
    type: "event",
    event: "chat",
    payload: { sessionKey: "other", state: "final" },
  });
  frame(first, "framereceived", {
    type: "event",
    event: "chat",
    seq: 11,
    payload: {
      sessionKey,
      state: "final",
      runId: "inject-message-1",
      message: { content: "unrecorded text", __openclaw: { id: "message-1", seq: 4 } },
    },
  });
  tracker.setPhase("versions-open");
  frame(second, "framereceived", {
    type: "event",
    event: "session.message",
    seq: 12,
    payload: { sessionKey, messageId: "message-1", messageSeq: 4, clientRunId: "client-1" },
  });
  frame(second, "framereceived", {
    type: "event",
    event: "sessions.changed",
    payload: {
      key: sessionKey,
      reason: "update",
      phase: "message",
      sessionId: "physical-session-1",
      updatedAt: 1780000000000,
    },
  });
  expect(tracker.events).toEqual([
    expect.objectContaining({
      socketId: 1,
      event: "chat",
      phase: "cold-open",
      seq: 11,
      messageSeq: 4,
      messageId: "message-1",
      runId: "inject-message-1",
      receivedAt: expect.any(Number),
    }),
    expect.objectContaining({
      socketId: 2,
      event: "session.message",
      phase: "versions-open",
      seq: 12,
      messageSeq: 4,
      messageId: "message-1",
      clientRunId: "client-1",
    }),
    expect.objectContaining({
      socketId: 2,
      event: "sessions.changed",
      reason: "update",
      eventPhase: "message",
      sessionId: "physical-session-1",
      updatedAt: 1780000000000,
    }),
  ]);
  expect(JSON.stringify(tracker.events)).not.toContain("unrecorded text");
  first.emit("close");
  tracker.dispose();
  expect(tracker.sockets).toEqual([
    expect.objectContaining({ socketId: 1, closedAt: expect.any(Number) }),
    expect.objectContaining({ socketId: 2, disposedAt: expect.any(Number) }),
  ]);
  expect(tracker.eventsComplete).toBe(true);
});

it("marks overflowing event traces incomplete without growing the retained metadata", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
    traceEvents: true,
  });
  const socket = new EventEmitter();
  page.emit("websocket", socket);
  for (let seq = 0; seq < 300; seq += 1) {
    frame(socket, "framereceived", {
      type: "event",
      event: "sessions.changed",
      seq,
      payload: { sessionKey },
    });
  }
  expect(tracker.events).toHaveLength(256);
  expect(tracker.eventsComplete).toBe(false);
  tracker.dispose();
});

it("rejects oversized event identities without retaining them", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
    traceEvents: true,
  });
  const socket = new EventEmitter();
  page.emit("websocket", socket);
  frame(socket, "framereceived", {
    type: "event",
    event: "session.message",
    payload: { sessionKey, messageId: "x".repeat(257) },
  });
  expect(tracker.events).toEqual([]);
  expect(tracker.eventsComplete).toBe(false);
  tracker.dispose();
});

it("marks overflowing connection metadata incomplete without growing the trace", () => {
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
    traceEvents: true,
  });
  for (let index = 0; index < 70; index += 1) {
    page.emit("websocket", new EventEmitter());
  }
  expect(tracker.sockets).toHaveLength(64);
  expect(tracker.eventsComplete).toBe(false);
  tracker.dispose();
  expect(page.listenerCount("websocket")).toBe(0);
});

it("requires a successful same-socket history request issued after the exact persisted event", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const page = new EventEmitter();
  const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
    sessionKeys: [sessionKey],
    traceEvents: true,
  });
  try {
    const socket = new EventEmitter();
    page.emit("websocket", socket);
    frame(socket, "framesent", { id: "old", method: "chat.history", params: { sessionKey } });
    const readPersistence = tracker.capturePersistence(sessionKey);
    frame(socket, "framereceived", {
      type: "event",
      event: "session.message",
      payload: { sessionKey, messageId: "committed", messageSeq: 7 },
    });
    frame(socket, "framereceived", { id: "old", ok: true, payload: { messages: [] } });
    expect(readPersistence("committed")).toBeUndefined();
    frame(socket, "framesent", { id: "new", method: "chat.history", params: { sessionKey } });
    expect(readPersistence("committed")).toBeUndefined();
    frame(socket, "framereceived", { id: "new", ok: true, payload: { messages: [] } });
    expect(readPersistence("another-message")).toBeUndefined();
    expect(readPersistence("committed")).toBe(7);
    expect(tracker.records[0]?.sentAt).toBe(tracker.events[0]?.receivedAt);
  } finally {
    tracker.dispose();
    now.mockRestore();
  }
});

it.each(["reconnect", "close", "anonymous", "failed refresh"] as const)(
  "rejects a %s while waiting for correlated persistence",
  (change) => {
    const page = new EventEmitter();
    const tracker = trackHistoryRpc(page as unknown as Pick<Page, "on" | "off">, {
      sessionKeys: [sessionKey],
      traceEvents: true,
    });
    const socket = new EventEmitter();
    page.emit("websocket", socket);
    const readPersistence = tracker.capturePersistence(sessionKey);
    if (change === "reconnect") {
      page.emit("websocket", new EventEmitter());
    } else if (change === "close") {
      socket.emit("close");
    } else if (change === "anonymous") {
      frame(socket, "framereceived", {
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey, phase: "message" },
      });
    } else {
      frame(socket, "framereceived", {
        type: "event",
        event: "session.message",
        payload: { sessionKey, messageId: "committed", messageSeq: 7 },
      });
      frame(socket, "framesent", { id: "failed", method: "chat.history", params: { sessionKey } });
      frame(socket, "framereceived", { id: "failed", ok: false });
    }
    expect(() => readPersistence("committed")).toThrow(/Persistence observation/);
    tracker.dispose();
  },
);

import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { expect, it } from "vitest";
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

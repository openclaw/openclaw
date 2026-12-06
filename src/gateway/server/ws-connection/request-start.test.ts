import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleGatewayRequestStart } from "./request-start.js";

const permissions: Promise<void>[] = [];
const workRequest = { method: "chat.send" };
const subscribeRequest = { method: "sessions.messages.subscribe", params: { key: "session" } };
function requestStart(
  bytes = 1,
  request: Parameters<typeof scheduleGatewayRequestStart>[1] = workRequest,
  connId = "connection",
): Promise<void> {
  const permission = scheduleGatewayRequestStart(bytes, request, connId);
  if (!permission) {
    throw new Error("expected start capacity");
  }
  permissions.push(permission);
  return permission;
}

afterEach(async () => {
  await Promise.all(permissions.splice(0));
  vi.restoreAllMocks();
});

describe("Gateway request start fairness", () => {
  it("yields to socket I/O before each reconnect preparation start", async () => {
    const methods = [
      { method: "sessions.subscribe", params: { limit: 100 } },
      { method: "models.list" },
      { method: "sessions.messages.subscribe", params: { includeApprovals: true } },
      { method: "sessions.messages.subscribe", params: { initialHistory: {} } },
    ];
    const events: string[] = [];
    const starts = methods.map((request, index) =>
      requestStart(100, request, `reconnect-${index}`).then(() => {
        events.push(`start-${index}`);
        if (index === 0) {
          void nextTurn().then(() => events.push("socket I/O"));
        }
      }),
    );
    await Promise.all(starts);
    expect(events).toEqual(["start-0", "socket I/O", "start-1", "start-2", "start-3"]);
  });

  it("prioritizes lifecycle starts while preserving same-connection mutation order", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const events: string[] = [];
    const start = (method: string, connId: string, params = {}) =>
      requestStart(100, { method, params }, connId).then(() => events.push(`${connId}:${method}`));
    // The first start leaves the queue immediately; the rest form an ordinary backlog.
    const starts = [
      start("chat.send", "first"),
      start("chat.send", "ordinary"),
      start("chat.send", "blocked"),
      start("gateway.suspend.status", "blocked"),
      start("update.status", "operator"),
      start("gateway.suspend.handoff", "operator"),
      start("gateway.suspend.resume", "blocked"),
    ];
    await Promise.all(starts);
    expect(events).toEqual([
      "first:chat.send",
      "blocked:gateway.suspend.status",
      "operator:update.status",
      "operator:gateway.suspend.handoff",
      "ordinary:chat.send",
      "blocked:chat.send",
      "blocked:gateway.suspend.resume",
    ]);
  });

  it.each([false, true])(
    "yields after actual caller work (ready continuation: %s)",
    async (continuation) => {
      let workClock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => workClock);
      const events: string[] = [];
      let sentinel: Promise<void> | undefined;
      const first = requestStart().then(async () => {
        if (continuation) {
          await Promise.resolve();
        }
        events.push("first");
        workClock += 20;
        sentinel = nextTurn().then(() => {
          events.push("yield");
        });
      });
      const second = requestStart().then(() => {
        events.push("second");
      });
      await Promise.all([first, second]);
      await sentinel;
      expect(events).toEqual(["first", "yield", "second"]);
    },
  );

  it("shares the per-turn start limit across work and controls even when elapsed work stays zero", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const starts: number[] = [];
    let seenAtYield: number | undefined;
    let sentinel: Promise<void> | undefined;
    const callers = Array.from({ length: 65 }, (_, index) =>
      requestStart(1, index % 2 ? subscribeRequest : workRequest, `client-${index}`).then(() => {
        starts.push(index);
        if (index === 0) {
          sentinel = nextTurn().then(() => {
            seenAtYield = starts.length;
          });
        }
      }),
    );
    await Promise.all(callers);
    await sentinel;
    expect(seenAtYield).toBe(64);
    expect(starts).toEqual(Array.from({ length: 65 }, (_, index) => index));
  });

  it.each([
    { kind: "work", count: 256, bytes: 1, request: workRequest, overflow: workRequest },
    {
      kind: "control",
      count: 16,
      bytes: 180,
      request: { method: "sessions.messages.unsubscribe", params: { key: "session" } },
      overflow: subscribeRequest,
    },
  ])(
    "bounds one connection's $kind queue without consuming another connection's capacity",
    async ({ count, bytes, request, overflow }) => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const active = requestStart();
      const accepted = Array.from({ length: count }, () => requestStart(bytes, request));
      expect(scheduleGatewayRequestStart(bytes, overflow, "connection")).toBeNull();
      const other = requestStart(bytes, overflow, "another-connection");
      await Promise.all([active, ...accepted, other]);
      await expect(requestStart(bytes, overflow)).resolves.toBeUndefined();
    },
  );

  it("reserves subscription capacity while preserving FIFO order and work limits", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const starts: number[] = [];
    const work = Array.from({ length: 1025 }, (_, index) =>
      requestStart(1, workRequest, `work-${index % 4}`).then(() => starts.push(index)),
    );
    const controls = Array.from({ length: 600 }, (_, index) =>
      requestStart(180, subscribeRequest, `client-${Math.floor(index / 6)}`).then(() =>
        starts.push(index + work.length),
      ),
    );
    for (const [bytes, request] of [
      [1, workRequest],
      [1, { method: "sessions.subscribe" }],
      [1, { ...subscribeRequest, params: { key: "session", includeApprovals: true } }],
      [4097, subscribeRequest],
    ] as const) {
      expect(scheduleGatewayRequestStart(bytes, request, "another-client")).toBeNull();
    }
    await Promise.all([...work, ...controls]);
    expect(starts).toEqual(Array.from({ length: 1625 }, (_, index) => index));
    await expect(requestStart()).resolves.toBeUndefined();
  });

  it.each([
    { kind: "control frames", bytes: 1, count: 1024, request: subscribeRequest },
    { kind: "control bytes", bytes: 4096, count: 256, request: subscribeRequest },
    { kind: "work bytes", bytes: 25 * 1024 * 1024, count: 2, request: workRequest },
  ])(
    "bounds $kind waiting capacity at $count frames of $bytes bytes",
    async ({ bytes, count, request }) => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const active = requestStart(bytes, request);
      const queued = Array.from({ length: count }, (_, index) =>
        requestStart(bytes, request, `client-${index}`),
      );
      expect(scheduleGatewayRequestStart(bytes, request, "overflow")).toBeNull();
      if (request === workRequest) {
        expect(scheduleGatewayRequestStart(1, workRequest, "connection")).toBeNull();
      }
      const other = requestStart(1, request === subscribeRequest ? workRequest : subscribeRequest);
      await Promise.all([active, other, ...queued]);
      await expect(requestStart(bytes, request, "overflow")).resolves.toBeUndefined();
    },
  );
});

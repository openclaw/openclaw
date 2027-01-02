import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  createBrowserStopOrder,
  GatewayRequestStartTimeoutError,
  scheduleGatewayRequestStart,
} from "./request-start.js";

const permissions: Promise<void>[] = [];
const releases: (() => void)[] = [];
function heldCompletion() {
  const completion = createDeferredCore();
  releases.push(completion.resolve);
  return completion;
}
const workRequest = { method: "chat.send" };
const subscribeRequest = { method: "sessions.messages.subscribe", params: { key: "session" } };
const stopRequest = { method: "sessions.abort", params: { key: "main" } };
const withdrawalRequest = {
  method: "chat.abort",
  params: { sessionKey: "main", runId: "pending", discardPendingInput: true },
};
const independentReads = [
  "health",
  "chat.history",
  "board.get",
  "sessions.resolve",
  "sessions.list",
  "sessions.catalog.list",
  "cron.list",
  "push.web.vapidPublicKey",
  "sessions.github.options",
  "progressCard.get",
  "controlUi.sessionPullRequests.subscribe",
  "workboard.cards.list",
  "github.preview",
  "sessions.describe",
  "users.list",
  "agents.list",
  "agent.identity.get",
  "plugins.controlUi.list",
  "workboard.boards.list",
];
function requestStart(
  bytes = 1,
  request: Parameters<typeof scheduleGatewayRequestStart>[1] = workRequest,
  connId = "connection",
  settled = Promise.resolve(),
  signal?: AbortSignal,
): Promise<void> {
  const permission = scheduleGatewayRequestStart(bytes, request, connId, settled, signal);
  if (!permission) {
    throw new Error("expected start capacity");
  }
  permissions.push(permission);
  return permission;
}

function holdPreparations(
  request: Parameters<typeof scheduleGatewayRequestStart>[1] = { method: "models.list" },
) {
  const held = Array.from({ length: 4 }, heldCompletion);
  return {
    held,
    start: () =>
      Promise.all(
        held.map((completion, index) =>
          requestStart(100, request, `held-${index}`, completion.promise),
        ),
      ),
  };
}

function recordStarts(label = (method: string, _connId: string) => method) {
  const starts: string[] = [];
  const start = (method: string, connId = "viewer", params: unknown = {}) =>
    requestStart(100, { method, params }, connId).then(() => {
      starts.push(label(method, connId));
    });
  return { starts, start };
}

afterEach(async () => {
  for (const release of releases.splice(0)) {
    release();
  }
  vi.useRealTimers();
  await Promise.all(permissions.splice(0));
  vi.restoreAllMocks();
});

describe("Gateway request start fairness", () => {
  it("bounds concurrent reconnect preparations through settlement and yields before each start", async () => {
    const methods = [
      { method: "sessions.subscribe", params: { limit: 100 } },
      { method: "models.list" },
      { method: "sessions.messages.subscribe", params: { includeApprovals: true } },
      { method: "sessions.messages.subscribe", params: { initialHistory: {} } },
    ];
    const completions = Array.from({ length: 8 }, heldCompletion);
    const full = createDeferredCore();
    const fifth = createDeferredCore();
    const events: string[] = [];
    completions.forEach((completion, index) => {
      const permission = requestStart(
        100,
        methods[index % methods.length]!,
        `reconnect-${index}`,
        completion.promise,
      );
      permissions.push(
        permission.then(() => {
          events.push(`start-${index}`);
          if (index === 0) {
            void nextTurn().then(() => events.push("socket I/O"));
          }
          if (index === 3) {
            void nextTurn().then(full.resolve);
          }
          if (index === 4) {
            fifth.resolve();
          }
        }),
      );
    });
    await full.promise;
    expect(events).toEqual(["start-0", "socket I/O", "start-1", "start-2", "start-3"]);
    completions[0]!.resolve();
    await fifth.promise;
    expect(events.at(-1)).toBe("start-4");
  });

  it("parks preparations without blocking reads or reordering connection mutations", async () => {
    const { held, start: startHeld } = holdPreparations();
    const { starts, start } = recordStarts();
    await startHeld();
    const subscription = start("sessions.messages.subscribe", "viewer", {
      key: "main",
      includeApprovals: true,
    });
    const unsubscribe = start("sessions.messages.unsubscribe", "viewer", { key: "main" });
    const mutation = start("chat.send", "viewer");
    for (const method of independentReads) {
      void start(method, "viewer");
    }
    void start("sessions.create", "another-viewer");
    await nextTurn();
    expect(starts).toEqual([...independentReads, "sessions.create"]);
    held[0]!.resolve();
    await Promise.all([subscription, unsubscribe, mutation]);
    expect(starts.slice(independentReads.length + 1)).toEqual([
      "sessions.messages.subscribe",
      "sessions.messages.unsubscribe",
      "chat.send",
    ]);
  });

  it("starts event-only roster subscriptions while snapshot preparation is saturated", async () => {
    const { held, start } = holdPreparations();
    await start();
    const { starts, start: record } = recordStarts((_method, connId) => connId);
    const eventOnly = record("sessions.subscribe", "events");
    const messageBodies = record("sessions.subscribe", "bodies", { includeMessageBodies: true });
    const snapshot = record("sessions.subscribe", "snapshot", { limit: 100 });
    await nextTurn();
    expect(starts).toEqual(["events", "bodies"]);
    held[0]!.resolve();
    await Promise.all([eventOnly, messageBodies, snapshot]);
    expect(starts.at(-1)).toBe("snapshot");
  });

  it("keeps a parked catalog read from blocking later connection work", async () => {
    const { held, start } = holdPreparations();
    await start();
    const { starts, start: record } = recordStarts();
    const requests = [
      { method: "models.list" },
      { method: "sessions.subscribe", params: {} },
      subscribeRequest,
      { method: "sessions.messages.unsubscribe", params: { key: "session" } },
      workRequest,
    ].map((request) => record(request.method, "viewer", "params" in request ? request.params : {}));
    await nextTurn();
    expect(starts).toEqual([
      "sessions.subscribe",
      "sessions.messages.subscribe",
      "sessions.messages.unsubscribe",
      "chat.send",
    ]);
    held[0]!.resolve();
    await Promise.all(requests);
    expect(starts.at(-1)).toBe("models.list");
  });

  it("prioritizes lifecycle starts while preserving same-connection mutation order", async () => {
    const { held, start: startHeld } = holdPreparations();
    const { starts: events, start } = recordStarts((method, connId) => `${connId}:${method}`);
    await startHeld();
    const parked = start("sessions.subscribe", "blocked", { limit: 100 });
    const mutation = start("chat.send", "blocked", { sessionKey: "agent:main:alpha" });
    const stop = start("sessions.abort", "blocked", {
      key: "agent:main:beta",
      userInitiated: true,
    });
    const resume = start("gateway.suspend.resume", "blocked");
    const ordinary = start("chat.send", "ordinary");
    const status = start("gateway.suspend.status", "blocked");
    const update = start("update.status", "operator");
    const handoff = start("gateway.suspend.handoff", "operator");
    await nextTurn();
    expect(events).toEqual([
      "blocked:gateway.suspend.status",
      "operator:update.status",
      "operator:gateway.suspend.handoff",
      "ordinary:chat.send",
    ]);
    held[0]!.resolve();
    await Promise.all([parked, mutation, stop, resume, status, update, handoff, ordinary]);
    expect(events.slice(4)).toEqual([
      "blocked:sessions.subscribe",
      "blocked:chat.send",
      "blocked:sessions.abort",
      "blocked:gateway.suspend.resume",
    ]);
  });

  it("starts only bounded health pings ahead of queued reads while preparation is saturated", async () => {
    const { held, start: startHeld } = holdPreparations();
    await startHeld();
    const { starts, start } = recordStarts();
    const ping = (bytes: number, label: string) =>
      requestStart(bytes, { method: "health.ping" }, "viewer").then(() => starts.push(label));
    const waiting = [
      start("sessions.subscribe", "viewer", { limit: 100 }),
      start("chat.send"),
      start("gateway.suspend.resume"),
      start("health"),
      start("gateway.suspend.status"),
      start("health.ping.extra"),
      ping(4097, "oversized"),
      ping(4096, "ping"),
      start("update.status"),
    ];
    await nextTurn();
    expect(starts).toEqual(["gateway.suspend.status", "ping", "update.status", "health"]);
    held[0]!.resolve();
    await Promise.all(waiting);
    expect(starts.slice(4)).toEqual([
      "sessions.subscribe",
      "chat.send",
      "gateway.suspend.resume",
      "health.ping.extra",
      "oversized",
    ]);
  });

  it("starts a bounded Stop past parked snapshots without overtaking an older ready control", async () => {
    const { held, start: startHeld } = holdPreparations();
    await startHeld();
    const { starts, start } = recordStarts((method, connId) => `${connId}:${method}`);
    const waiting = [
      start("sessions.subscribe", "a", { limit: 100 }),
      start("sessions.subscribe", "b", { limit: 100 }),
      start("sessions.subscribe", "c", { limit: 100 }),
      start("sessions.subscribe", "d", { limit: 100 }),
      start("gateway.suspend.resume", "b"),
      start("update.status", "operator"),
      requestStart(4096, { method: "sessions.abort" }, "a").then(() => starts.push("a:stop")),
      start("sessions.get", "a", { key: "other" }),
      start("chat.metadata", "a", { sessionKey: "other" }),
      start("chat.pendingInputs.own", "a", { sessionKey: "other" }),
      start("chat.pendingInputs.own", "d", { sessionKey: "main", inputIds: ["pending"] }),
      requestStart(100, withdrawalRequest, "d").then(() => starts.push("d:withdraw")),
      requestStart(4096, withdrawalRequest, "a").then(() => starts.push("a:withdraw")),
      start("chat.abort", "a", { sessionKey: "main" }),
      requestStart(4096, withdrawalRequest, "b").then(() => starts.push("b:withdraw")),
      requestStart(4097, withdrawalRequest, "c").then(() => starts.push("c:oversized")),
      requestStart(4097, { method: "sessions.abort" }, "a").then(() => starts.push("a:oversized")),
      start("chat.send", "a"),
    ];
    await nextTurn();
    expect(starts).toEqual([
      "operator:update.status",
      "a:stop",
      "a:sessions.get",
      "a:chat.metadata",
      "a:chat.pendingInputs.own",
      "a:withdraw",
      "a:chat.abort",
    ]);
    held[0]!.resolve();
    await Promise.all(waiting);
    expect(starts.filter((event) => event.startsWith("a:"))).toEqual([
      "a:stop",
      "a:sessions.get",
      "a:chat.metadata",
      "a:chat.pendingInputs.own",
      "a:withdraw",
      "a:chat.abort",
      "a:sessions.subscribe",
      "a:oversized",
      "a:chat.send",
    ]);
    expect(starts.filter((event) => event.startsWith("b:"))).toEqual([
      "b:sessions.subscribe",
      "b:gateway.suspend.resume",
      "b:withdraw",
    ]);
    expect(starts.filter((event) => event.startsWith("c:"))).toEqual([
      "c:sessions.subscribe",
      "c:oversized",
    ]);
    expect(starts.filter((event) => event.startsWith("d:"))).toEqual([
      "d:sessions.subscribe",
      "d:chat.pendingInputs.own",
      "d:withdraw",
    ]);
  });

  it("releases a cancelled preparation waiter while earlier requests still own capacity", async () => {
    const { held, start } = holdPreparations({
      method: "sessions.subscribe",
      params: { limit: 100 },
    });
    const started = start();
    const controller = new AbortController();
    const cancelled = scheduleGatewayRequestStart(
      100,
      { method: "sessions.subscribe", params: { limit: 100 } },
      "cancelled",
      Promise.resolve(),
      controller.signal,
    );
    await started;
    controller.abort();
    await expect(cancelled).resolves.toBeUndefined();
    held.forEach((completion) => completion.resolve());
    await started;
    await expect(requestStart()).resolves.toBeUndefined();
  });

  it("expires parked starts at their own deadlines without releasing preparation capacity", async () => {
    const { held, start } = holdPreparations();
    vi.useFakeTimers({ now: 0, toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(performance, "now").mockImplementation(Date.now);
    const timeoutAt = (permission: Promise<void> | null) =>
      expect(permission).rejects.toBeInstanceOf(GatewayRequestStartTimeoutError).then(Date.now);
    const request = { method: "sessions.subscribe", params: { limit: 100 } };
    await start();
    const roster = timeoutAt(
      scheduleGatewayRequestStart(100, request, "roster", Promise.resolve()),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const receive = createBrowserStopOrder();
    const cfg = {};
    const config = () => cfg;
    const key = "agent:main:main";
    receive(100, { method: "sessions.patch", params: { key, label: "renamed" } }, false, config);
    const abort = { method: "sessions.abort", params: { key, userInitiated: true } };
    const stopOrder = receive(100, abort, true, config);
    const stop = timeoutAt(
      scheduleGatewayRequestStart(100, abort, "browser", Promise.resolve(), undefined, stopOrder),
    );
    await nextTurn();
    await vi.advanceTimersByTimeAsync(25_000);
    await nextTurn();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.all([roster, stop])).toEqual([30_000, 35_000]);
    const later = requestStart(100, request, "later");
    let started = false;
    void later.then(() => {
      started = true;
    });
    await nextTurn();
    expect(started).toBe(false);
    held[0]!.resolve();
    await later;
  });

  it.each(["settled", "cancelled"] as const)(
    "bounds settlement listeners while sibling requests are %s",
    async (outcome) => {
      const held = heldCompletion();
      const observeSettlement = vi.spyOn(held.promise, "then");
      const siblings = Array.from({ length: 3 }, heldCompletion);
      const request = { method: "models.list" };
      const start = (settled: Promise<void>, signal?: AbortSignal) => {
        return requestStart(100, request, "client", settled, signal);
      };
      await Promise.all([
        start(held.promise),
        ...siblings.map((sibling) => start(sibling.promise)),
      ]);
      for (let index = 0; index < 32; index++) {
        const completion = heldCompletion();
        const controller = new AbortController();
        const permission = start(completion.promise, controller.signal);
        await nextTurn();
        if (outcome === "cancelled") {
          controller.abort();
          completion.resolve();
        } else {
          const slot = index % siblings.length;
          siblings[slot]!.resolve();
          siblings[slot] = completion;
        }
        await permission;
      }
      expect(observeSettlement.mock.calls.length).toBeLessThanOrEqual(4);
    },
  );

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
    {
      kind: "ping control",
      count: 16,
      bytes: 100,
      request: subscribeRequest,
      overflow: { method: "health.ping" },
    },
  ])(
    "bounds one connection's $kind queue without consuming another connection's capacity",
    async ({ count, bytes, request, overflow }) => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const active = requestStart();
      const accepted = Array.from({ length: count }, () => requestStart(bytes, request));
      expect(
        scheduleGatewayRequestStart(bytes, overflow, "connection", Promise.resolve()),
      ).toBeNull();
      const other = requestStart(bytes, overflow, "another-connection");
      await Promise.all([active, ...accepted, other]);
      await expect(requestStart(bytes, overflow)).resolves.toBeUndefined();
    },
  );

  const target = "agent:research:beta";
  const row = { key: target, expectedSessionId: "beta-id" };
  const chat = { sessionKey: target, agentId: "research" };
  const steer = { ...chat, sessionId: "beta-id", runId: "pending" };
  it.each([
    ["sessions.setInvolvement", { ...row, hidden: true }],
    ["sessions.assignOwner", { key: target, owner: { type: "agent", id: "main" } }],
    ["sessions.patch", { ...row, snoozedUntil: null }],
    ["sessions.patch", { ...row, communication: { receive: "ask" } }],
    ["session.suggestions.add", { ...chat, text: "Try this" }],
    ...["edit", "dismiss", "send", "queue"].map(
      (resolution) => ["session.suggestions.resolve", { ...chat, id: "idea", resolution }] as const,
    ),
    ["chat.pendingInputs.own", { ...chat, inputIds: ["retired"] }],
    ["chat.pendingInputs.dismiss", { ...chat, sessionId: "beta-id", inputIds: ["retired"] }],
    ["chat.steerNow", steer],
    ["chat.steerNow", { ...steer, retryQueued: true }],
  ] as const)("orders %s before only overlapping Stop requests (%j)", (method, params) => {
    const cfg = { agents: { entries: { main: {}, research: {} } } };
    const receive = createBrowserStopOrder();
    const write = receive(100, { method, params }, false, () => cfg);
    const stop = (stopParams: Record<string, unknown>) =>
      receive(100, { method: "sessions.abort", params: stopParams }, true, () => cfg);
    expect(write?.policy.independentRead).toBe(false);
    const disjoint = stop({ key: "agent:main:beta" });
    expect(disjoint?.waiting?.() ?? false).toBe(false);
    disjoint?.onStart?.();
    const same = stop({ key: "beta", agentId: "research" });
    expect(same?.waiting?.()).toBe(true);
    write?.release?.();
    expect(same?.waiting?.()).toBe(false);
  });

  it("bounds browser ordering receipts before profile preparation reaches the start queue", () => {
    const receive = createBrowserStopOrder();
    const getConfig = () => ({});
    const send = () => receive(100, workRequest, false, getConfig);
    const clear = () =>
      receive(
        100,
        { method: "sessions.abort", params: { key: "main", clearQueued: true } },
        true,
        getConfig,
      );
    const fileRead = () => receive(100, { method: "sessions.files.list" }, false, getConfig);
    const work = Array.from({ length: 256 }, (_, i) => (i % 2 ? send() : fileRead()));
    expect(work.every(Boolean)).toBe(true);
    expect(send()).toBeNull();
    expect(fileRead()).toBeNull();
    const subscribe = () => receive(100, subscribeRequest, false, getConfig);
    const controls = [subscribe(), ...Array.from({ length: 15 }, clear)];
    expect(controls.every(Boolean)).toBe(true);
    expect(subscribe()).toBeNull();
    expect(receive(100, { method: "sessions.abort", params: {} }, false, getConfig)).toBeNull();
    expect(
      receive(
        100,
        { method: "sessions.abort", params: { key: "main", clearQueued: "yes" } },
        true,
        getConfig,
      ),
    ).toBeNull();
    expect(receive(4097, withdrawalRequest, true, getConfig)).toBeNull();
    expect(receive(100, withdrawalRequest, false, getConfig)).toBeNull();
    const reserved = receive(4096, withdrawalRequest, true, getConfig);
    expect(reserved).not.toBeNull();
    expect(clear()).toBeNull();
    expect(send()).toBeNull();
    expect(subscribe()).toBeNull();
    reserved?.release?.();
    reserved?.release?.();
    const replacement = clear();
    expect(replacement).not.toBeNull();
    expect(clear()).toBeNull();
    work[0]?.release?.();
    controls[0]?.release?.();
    expect(send()).not.toBeNull();
    expect(clear()).not.toBeNull();
    replacement?.release?.();
  });

  it("bounds protected browser receipts across connections before scheduler admission", () => {
    const getConfig = () => ({});
    const browsers = Array.from({ length: 17 }, () => {
      const receive = createBrowserStopOrder();
      for (let i = 0; i < 16; i++) {
        expect(receive(100, subscribeRequest, false, getConfig)).not.toBeNull();
      }
      return () => receive(4096, stopRequest, true, getConfig);
    });
    const receipts = browsers.slice(0, 16).map((stop) => stop());
    try {
      expect(receipts.every(Boolean)).toBe(true);
      expect(browsers[16]!()).toBeNull();
      receipts[0]?.release?.();
      const replacement = browsers[16]!();
      expect(replacement).not.toBeNull();
      replacement?.release?.();
    } finally {
      receipts.forEach((receipt) => receipt?.release?.());
    }
  });

  it.each(["connection", "global count", "global bytes"] as const)(
    "keeps a bounded Stop start when work and controls reach their %s limits",
    async (limit) => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const single = limit === "connection";
      const byBytes = limit === "global bytes";
      const cfg = {};
      const tryStart = (
        bytes: number,
        request: typeof workRequest,
        connId: string,
        browserStop = false,
      ) => {
        const order = browserStop
          ? createBrowserStopOrder()(bytes, request, true, () => cfg)
          : undefined;
        const start = scheduleGatewayRequestStart(
          bytes,
          request,
          connId,
          Promise.resolve(),
          undefined,
          order,
        );
        if (start) {
          permissions.push(start.finally(() => order?.release?.()));
        } else {
          order?.release?.();
        }
        return start;
      };
      void requestStart();
      const fill = (count: number, bytes: number, request: typeof workRequest) => {
        for (let i = 0; i < count; i++) {
          void requestStart(bytes, request, single ? "one" : `client-${i % 64}`);
        }
      };
      fill(byBytes ? 2 : single ? 256 : 1024, byBytes ? 25 * 1024 * 1024 : 1, workRequest);
      const conn = single ? "one" : "other";
      expect(tryStart(1, workRequest, conn)).toBeNull();
      expect(tryStart(4097, withdrawalRequest, conn)).toBeNull();
      expect(tryStart(1, { method: "chat.abort" }, conn)).toBeNull();
      expect(tryStart(4096, withdrawalRequest, conn)).not.toBeNull();
      fill((byBytes ? 256 : single ? 16 : 1024) - 1, byBytes ? 4096 : 1, subscribeRequest);
      expect(tryStart(1, subscribeRequest, conn)).toBeNull();
      expect(tryStart(1, { method: "update.status" }, conn)).toBeNull();
      expect(tryStart(4097, withdrawalRequest, conn, true)).toBeNull();
      expect(tryStart(100, withdrawalRequest, conn)).toBeNull();
      expect(tryStart(4096, withdrawalRequest, conn, true)).not.toBeNull();
      expect(tryStart(100, stopRequest, conn, true)).toBeNull();
      if (!single) {
        for (let i = 1; i < 16; i++) {
          expect(tryStart(4096, stopRequest, `other-${i}`, true)).not.toBeNull();
        }
        expect(tryStart(1, stopRequest, "last", true)).toBeNull();
      } else {
        expect(tryStart(100, stopRequest, "another", true)).not.toBeNull();
      }
      await Promise.all(permissions);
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
      expect(
        scheduleGatewayRequestStart(bytes, request, "another-client", Promise.resolve()),
      ).toBeNull();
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
      expect(scheduleGatewayRequestStart(bytes, request, "overflow", Promise.resolve())).toBeNull();
      if (request === workRequest) {
        expect(
          scheduleGatewayRequestStart(1, workRequest, "connection", Promise.resolve()),
        ).toBeNull();
      }
      const other = requestStart(1, request === subscribeRequest ? workRequest : subscribeRequest);
      await Promise.all([active, other, ...queued]);
      await expect(requestStart(bytes, request, "overflow")).resolves.toBeUndefined();
    },
  );
});

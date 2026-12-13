import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { SessionEventOutcome } from "../auto-reply/reply/session-event-contract.js";
import type {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-handoff.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import type { SystemEvent } from "../infra/system-events.js";
import {
  bindGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import {
  decodeSessionStateNoticeContextKey,
  enqueueSessionStateNotice,
} from "./session-state-notices.js";

const mocks = vi.hoisted(() => ({
  ownerKey: Symbol("session-state-notices-fixture"),
  nextId: 0,
  pending: [] as SystemEvent[],
  capture: vi.fn<typeof captureSessionEventTargetForHost>(async () => ({
    sessionId: "original",
    generation: "current",
  })),
  enqueue: vi.fn<typeof enqueueSessionEventForHost>(() => receipt("notice-turn")),
  acknowledge: vi.fn(async () => {}),
}));
vi.mock("../shared/global-singleton.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/global-singleton.js")>();
  const resolve = actual.resolveGlobalSingleton;
  return {
    ...actual,
    resolveGlobalSingleton: (...[key, ...rest]: Parameters<typeof resolve>) =>
      resolve(key === Symbol.for("openclaw.sessionStateNotices") ? mocks.ownerKey : key, ...rest),
  };
});

// mock-isolation: Exercise the real notice debouncer without starting model or SQLite work.
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: mocks.capture,
  combineSessionEventTargetsForHost: (targets: readonly SessionEventTarget[]) => targets[0],
  enqueueSessionEventForHost: mocks.enqueue,
  assertSessionEventTargetCurrent: vi.fn(),
}));
// mock-isolation: Fake-time coalescing must not borrow another suite's live store resolver.
vi.mock("../infra/system-event-ownership.js", () => ({ isSystemEventStoreCurrent: () => true }));
// mock-isolation: Keep pending occurrences local so these timer cases cannot drain shared queues.
vi.mock("../infra/system-events.js", () => ({
  enqueueSystemEventEntry: (text: string, options: Partial<SystemEvent>) => {
    const occurrence: SystemEvent = { text, ...options, id: String(mocks.nextId++), ts: 1 };
    mocks.pending.push(occurrence);
    return occurrence;
  },
  peekSystemEventEntries: () => [...mocks.pending],
}));
// mock-isolation: Observe adoption without opening cursor writers; the permissions suite covers native custody.
vi.mock("./session-state-notice-acknowledgment.js", () => ({
  acknowledgeSessionStateNoticesInWorker: mocks.acknowledge,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.pending.length = 0;
  mocks.nextId = 0;
});
afterEach(async () => {
  try {
    await drainGlobalSingletonLifecycleState("restart");
  } finally {
    vi.useRealTimers();
  }
});

type Notice = Parameters<typeof enqueueSessionStateNotice>[0];
function enqueue(targetSessionKey: string, options: Partial<Notice> = {}) {
  enqueueSessionStateNotice({
    watcherSessionKey: "agent:main:main",
    targetSessionKey,
    lastSeenSequence: 1,
    ...options,
  });
}

const done: SessionEventOutcome = { status: "completed", executionStarted: true, delivered: false };
function receipt(id: string, settled = Promise.resolve(done)) {
  return { id, accepted: Promise.resolve({ ok: true as const }), cancel: () => true, settled };
}

it.each([
  ["session-state:efbbbf6167656e743a6d61696e", "\uFEFFagent:main"],
  ["session-state:ff", undefined],
  ["other:ff", undefined],
  ...["", "abc", "zz"].map((hex) => [`session-state:${hex}`, undefined] as const),
] as const)("decodes only valid session-state context keys: %s", (key, expected) => {
  expect(decodeSessionStateNoticeContextKey(key)).toBe(expected);
});

it("cancels a newer watcher buffer when an older queued batch starts during close", async () => {
  const firstSettled = createDeferred<SessionEventOutcome>();
  const secondSettled = createDeferred<SessionEventOutcome>();
  const secondEnqueued = createDeferred();
  mocks.enqueue
    .mockImplementationOnce(() => receipt("first-batch", firstSettled.promise))
    .mockImplementationOnce(() => {
      secondEnqueued.resolve();
      return receipt("second-batch", secondSettled.promise);
    });
  try {
    enqueue("agent:main:first");
    await vi.advanceTimersByTimeAsync(20_000);
    enqueue("agent:main:second");
    await vi.advanceTimersByTimeAsync(20_000);
    enqueue("agent:main:third");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.enqueue).toHaveBeenCalledOnce();
    await mocks.enqueue.mock.calls[0]![1].onAdopted?.();
    await secondEnqueued.promise;
    firstSettled.resolve(done);
    secondSettled.resolve(done);
    await drainGlobalSingletonLifecycleState("restart");
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
  } finally {
    firstSettled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
    secondSettled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
    await drainGlobalSingletonLifecycleState("restart");
  }
});

it("keeps different captured delivery routes in separate watcher batches", async () => {
  for (const to of ["first", "second"]) {
    mocks.capture.mockResolvedValueOnce({
      sessionId: "original",
      generation: "current",
      deliveryContext: { channel: "slack", to },
    });
  }
  for (const targetSessionKey of ["agent:main:first", "agent:main:second"]) {
    enqueue(targetSessionKey);
  }
  await vi.advanceTimersByTimeAsync(20_000);
  expect(
    mocks.enqueue.mock.calls.map(([, options]) => [
      options.expectedTarget?.deliveryContext?.to,
      options.occurrences?.length,
    ]),
  ).toEqual([
    ["first", 1],
    ["second", 1],
  ]);
});

it("keeps the first deadline and acknowledges coalesced store notices only upon adoption", async () => {
  const watcherStorePath = "/synthetic/store.sqlite";
  const watcherSessionKey = "agent:main:main";
  const targets = ["agent:main:slack:channel:C01234567", "agent:main:second"] as const;
  enqueue(targets[0], { watcherStorePath, lastSeenSequence: 42 });
  await vi.advanceTimersByTimeAsync(10_000);
  enqueue(targets[1], { watcherStorePath, lastSeenSequence: 2 });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.acknowledge).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  const options = mocks.enqueue.mock.calls[0]![1];
  expect(options).toMatchObject({
    source: "session_state",
    replyExpectation: "optional",
    expectedTarget: { sessionId: "original", generation: "current" },
    occurrences: targets.map(() => ({ sessionStorePath: watcherStorePath })),
  });
  expect(mocks.enqueue.mock.calls[0]![0]).toContain("reply exactly NO_REPLY");
  expect(mocks.acknowledge).not.toHaveBeenCalled();
  await options.onAdopted?.();
  expect(mocks.acknowledge).toHaveBeenCalledWith(
    watcherSessionKey,
    targets.map((targetSessionKey) => ({ targetSessionKey, watcherStorePath })),
    expect.any(Function),
    expect.objectContaining({ assertCurrent: expect.any(Function) }),
  );
});

it.each([
  { watcherSessionKey: "agent:main:main", queueOnly: true },
  { watcherSessionKey: "agent:main:subagent:child", queueOnly: false },
])("keeps ambient notices passive for $watcherSessionKey", async (options) => {
  enqueue("agent:main:group:watched", { ...options, lastSeenSequence: 42 });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(mocks.pending).toHaveLength(1);
  expect(mocks.capture).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.acknowledge).not.toHaveBeenCalled();
});

it("does not adopt a notice consumed during coalescing", async () => {
  enqueue("agent:main:group:watched", { lastSeenSequence: 42 });
  await vi.advanceTimersByTimeAsync(1);
  mocks.pending.length = 0;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.acknowledge).not.toHaveBeenCalled();
});

it("preserves the captured Gateway context resolver across detached debouncing and adoption while isolating request ALS", async () => {
  const requestAls = new AsyncLocalStorage<string>();
  const gatewayResolver: GatewayContextResolver = () => undefined;
  const observedEnqueueResolvers: Array<GatewayContextResolver | undefined> = [];
  const observedAckResolvers: Array<GatewayContextResolver | undefined> = [];
  mocks.enqueue.mockImplementation(() => {
    const scope = getPluginRuntimeGatewayRequestScope();
    expect(scope?.pluginId).toBeUndefined();
    expect(requestAls.getStore()).toBeUndefined();
    observedEnqueueResolvers.push(scope?.resolveGatewayContext);
    return receipt("gateway-bound");
  });
  mocks.acknowledge.mockImplementation(async () => {
    expect(requestAls.getStore()).toBeUndefined();
    observedAckResolvers.push(getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext);
  });

  requestAls.run("caller-request", () => {
    withPluginRuntimeGatewayRequestScope(
      {
        isWebchatConnect: () => false,
        resolveGatewayContext: gatewayResolver,
        pluginId: "caller-plugin",
      },
      () => {
        enqueue("agent:main:watched-child", { lastSeenSequence: 7 });
      },
    );
  });
  await vi.advanceTimersByTimeAsync(20_000);

  expect(observedEnqueueResolvers).toEqual([gatewayResolver]);
  await mocks.enqueue.mock.calls[0]![1].onAdopted?.();
  expect(observedAckResolvers).toEqual([gatewayResolver]);
});

it("coalesces mixed bound, canonical-alias, and unbound notices in one 20s batch while dropping consumed resolvers", async () => {
  const gatewayA: GatewayContextResolver = () => undefined;
  const scheduledGatewayA: GatewayContextResolver = () => undefined;
  bindGatewayContextResolver(scheduledGatewayA, gatewayA);
  const observed: Array<[GatewayContextResolver | undefined, number | undefined]> = [];
  mocks.enqueue.mockImplementation((_text, options) => {
    observed.push([
      getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
      options.occurrences?.length,
    ]);
    return receipt(`batch-${observed.length}`);
  });

  enqueue("agent:main:first-unbound", { lastSeenSequence: 1 });
  await vi.advanceTimersByTimeAsync(5_000);
  withPluginRuntimeGatewayContextResolver(gatewayA, () => {
    enqueue("agent:main:second-rpc", { lastSeenSequence: 2 });
  });
  await vi.advanceTimersByTimeAsync(5_000);
  withPluginRuntimeGatewayContextResolver(scheduledGatewayA, () => {
    enqueue("agent:main:third-scheduled", { lastSeenSequence: 3 });
  });
  await vi.advanceTimersByTimeAsync(5_000);
  enqueue("agent:main:fourth-unbound", { lastSeenSequence: 4 });
  await vi.advanceTimersByTimeAsync(4_999);
  expect(observed).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(observed).toEqual([[scheduledGatewayA, 4]]);

  mocks.pending.length = 0;
  withPluginRuntimeGatewayContextResolver(gatewayA, () => {
    enqueue("agent:main:consumed-bound", { lastSeenSequence: 5 });
  });
  await vi.advanceTimersByTimeAsync(1_000);
  mocks.pending.length = 0;
  enqueue("agent:main:surviving-unbound", { lastSeenSequence: 6 });
  await vi.advanceTimersByTimeAsync(19_000);
  expect(observed).toEqual([
    [scheduledGatewayA, 4],
    [undefined, 1],
  ]);
});

it("preserves the full 20s debounce window and FIFO order without mixing distinct Gateway owners", async () => {
  const gatewayA: GatewayContextResolver = () => undefined;
  const gatewayB: GatewayContextResolver = () => undefined;
  const firstSettled = createDeferred<SessionEventOutcome>();
  const observed: Array<[GatewayContextResolver | undefined, string[]]> = [];
  mocks.enqueue.mockImplementation((_text, options) => {
    observed.push([
      getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
      (options.occurrences ?? []).map((event) => event.text),
    ]);
    return observed.length === 1 ? receipt("batch-a", firstSettled.promise) : receipt("batch-b");
  });

  withPluginRuntimeGatewayContextResolver(gatewayA, () => {
    enqueue("agent:main:first", { lastSeenSequence: 1 });
  });
  await vi.advanceTimersByTimeAsync(5_000);
  withPluginRuntimeGatewayContextResolver(gatewayB, () => {
    enqueue("agent:main:second", { lastSeenSequence: 2 });
  });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(observed).toEqual([]);

  await vi.advanceTimersByTimeAsync(1);
  expect(observed).toHaveLength(1);
  expect(observed[0]?.[0]).toBe(gatewayA);
  expect(observed[0]?.[1]).toHaveLength(1);

  firstSettled.resolve(done);
  await vi.advanceTimersByTimeAsync(0);
  expect(observed).toHaveLength(2);
  expect(observed[1]?.[0]).toBe(gatewayB);
  expect(observed[1]?.[1]).toHaveLength(1);
});

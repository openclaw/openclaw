import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { SessionEventOutcome } from "../auto-reply/reply/session-event-contract.js";
import type {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-handoff.js";
import type { SystemEvent } from "../infra/system-events.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import {
  decodeSessionStateNoticeContextKey,
  enqueueSessionStateNotice,
} from "./session-state-notices.js";

const mocks = vi.hoisted(() => ({
  ownerKey: Symbol("session-state-notices-fixture"),
  pending: [] as SystemEvent[],
  capture: vi.fn<typeof captureSessionEventTargetForHost>(async () => ({
    sessionId: "original",
    generation: "current",
  })),
  enqueue: vi.fn<typeof enqueueSessionEventForHost>(() => receipt("notice-turn")),
  acknowledge: vi.fn<
    typeof import("./session-state-notice-acknowledgment.js").acknowledgeSessionStateNoticesInWorker
  >(async () => {}),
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
    const occurrence: SystemEvent = { text, ...options, id: String(mocks.pending.length), ts: 1 };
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
    expect(mocks.enqueue.mock.calls[0]![1].visibleGatewayOwners).toEqual([new Set()]);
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

it("keeps the first deadline and FIFO across Gateways but requeues only each target’s owners", async () => {
  const watcherStorePath = "/synthetic/store.sqlite";
  const watcherSessionKey = "agent:main:main";
  const targets = [
    "agent:main:slack:channel:C01234567",
    "agent:main:second",
    "agent:main:second",
  ] as const;
  const first = () => undefined;
  const second = () => undefined;
  const owners = new Set([first, second]);
  withPluginRuntimeGatewayContextResolver(first, () =>
    enqueue(targets[0], { watcherStorePath, lastSeenSequence: 42 }),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  withPluginRuntimeGatewayContextResolver(second, () =>
    enqueue(targets[1], { watcherStorePath, lastSeenSequence: 2 }),
  );
  withPluginRuntimeGatewayContextResolver(first, () =>
    enqueue(targets[2], { watcherStorePath, lastSeenSequence: 3 }),
  );
  await vi.advanceTimersByTimeAsync(18_999);
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.acknowledge).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  const [text, options] = mocks.enqueue.mock.calls[0]!;
  expect(options).toMatchObject({
    source: "session_state",
    replyExpectation: "optional",
    expectedTarget: { sessionId: "original", generation: "current" },
    occurrences: targets.map((target, index) => ({
      id: String(index),
      text: expect.stringContaining(target),
      sessionStorePath: watcherStorePath,
    })),
  });
  expect(options.visibleGatewayOwners).toEqual([
    new Set([first]),
    new Set([second]),
    new Set([first]),
  ]);
  expect(text).toBe(mocks.pending.map((event) => event.text).join("\n"));
  expect(text).toContain("reply exactly NO_REPLY");
  expect(mocks.acknowledge).not.toHaveBeenCalled();
  await options.onAdopted?.();
  expect(mocks.acknowledge).toHaveBeenCalledWith(
    watcherSessionKey,
    targets.map((targetSessionKey) => ({ targetSessionKey, watcherStorePath })),
    expect.any(Function),
    expect.objectContaining({ assertCurrent: expect.any(Function) }),
  );
  const publish = mocks.acknowledge.mock.calls[0]![2];
  for (const [targetSessionKey, lastSeenSequence, expected] of [
    [targets[0], 43, new Set([first])],
    [targets[1], 4, owners],
  ] as const) {
    publish({
      watcherSessionKey,
      watcherStorePath,
      targetSessionKey,
      lastSeenSequence,
      queueOnly: false,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.enqueue.mock.calls.at(-1)?.[1].visibleGatewayOwners).toEqual([expected]);
  }
  expect(mocks.enqueue).toHaveBeenCalledTimes(3);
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

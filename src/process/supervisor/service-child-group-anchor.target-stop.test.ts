import { Duplex, PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { createStubChild } from "./adapters/child.test-support.js";
import type {
  ServiceChildAnchorMessage,
  ServiceChildControlPayload,
} from "./service-child-protocol.js";

const io = vi.hoisted(() => ({
  socket: undefined as Duplex | undefined,
  frames: [] as ServiceChildAnchorMessage[],
  spawn: vi.fn(),
  live: new Set<number>(),
  denyKill: false,
  denyTerm: false,
  identityUnavailable: false,
  finish: vi.fn(),
  subscriptions: [] as Array<{ pending: boolean; count: number }>,
  drain: vi.fn(),
}));

vi.mock("../../shared/deferred.js", async (original) => {
  const actual = await original<typeof import("../../shared/deferred.js")>();
  return {
    ...actual,
    createDeferredCore: <T>() => {
      const deferred = actual.createDeferredCore<T>();
      const subscriptions = { pending: true, count: 0 };
      io.subscriptions.push(subscriptions);
      const then = deferred.promise.then.bind(deferred.promise);
      vi.spyOn(deferred.promise, "then").mockImplementation((...args) => {
        subscriptions.count += 1;
        return then(...args);
      });
      void then(
        () => {
          subscriptions.pending = false;
        },
        () => {
          subscriptions.pending = false;
        },
      );
      return deferred;
    },
  };
});

vi.mock("./linux-child-subreaper.js", async (original) => ({
  ...(await original<typeof import("./linux-child-subreaper.js")>()),
  acquireLinuxChildSubreaper: () => ({
    children: () => [...io.live],
    retainSpawnedChild: () => {},
    drain: io.drain,
  }),
}));

vi.mock("node:net", async (original) => ({
  ...(await original<typeof import("node:net")>()),
  Socket: class extends Duplex {
    constructor() {
      super({
        read() {},
        write(chunk, _encoding, done) {
          io.frames.push(JSON.parse(String(chunk)));
          done();
        },
      });
      io.socket = this;
    }
    connect() {
      return this;
    }
  },
}));
vi.mock("node:module", async (original) => {
  const actual = await original<typeof import("node:module")>();
  const { mockNodeBuiltinModule } =
    await import("../../plugin-sdk/test-helpers/node-builtin-mocks.js");
  return mockNodeBuiltinModule(async () => actual, {
    createRequire: (filename: string | URL) => {
      const require = actual.createRequire(filename);
      return Object.assign(
        (id: string) =>
          id === "bun:ffi" ? { dlopen: () => ({ symbols: { shutdown: () => 0 } }) } : require(id),
        require,
      );
    },
  });
});
vi.mock("../linux-oom-score-spawn.js", async (original) => ({
  ...(await original<typeof import("../linux-oom-score-spawn.js")>()),
  spawnWithInheritedOomScore: io.spawn,
}));
vi.mock("./service-child-group-ownership.js", async (original) => ({
  ...(await original<typeof import("./service-child-group-ownership.js")>()),
  describeReleasedProcesses: () =>
    [...io.live].map((pid) => ({ pid, ownedBySupervisor: true, startTime: 100 })),
  hasLiveOwnedProcessGroupMembers: () => io.live.size > 0,
}));
vi.mock("../../shared/pid-alive.js", async (original) => ({
  ...(await original<typeof import("../../shared/pid-alive.js")>()),
  getProcessInstanceStartTime: () => 100,
  isPidDefinitelyDeadAsync: async (pid: number) => !io.live.has(pid),
}));
vi.mock("@openclaw/proc-safe/identity", async (original) => ({
  ...(await original<typeof import("@openclaw/proc-safe/identity")>()),
  isSupported: () => true,
  readProcessIdentity: (pid: number) => {
    if (io.identityUnavailable && pid === 1236) {
      throw new Error("synthetic identity observation unavailable");
    }
    return io.live.has(pid) ? { pid, startTimeMicros: 100, exited: false } : null;
  },
}));
vi.mock("./service-child-group-anchor-io.js", async (original) => ({
  ...(await original<typeof import("./service-child-group-anchor-io.js")>()),
  closeFds: () => {},
  finishAnchorTransport: io.finish,
  relayCommandOutput: (_source: unknown, _destination: unknown, ended: () => void) => {
    ended();
    return async () => {};
  },
}));

const events = ["message", "disconnect", "SIGTERM", "SIGINT"] as const;
const baseline = new Map(events.map((event) => [event, process.listeners(event)]));
const { runServiceChildGroupAnchor } = await import("./service-child-group-anchor.js");
const removeAnchorListeners = () => {
  for (const event of events) {
    for (const listener of process.listeners(event)) {
      if (!baseline.get(event)!.includes(listener)) {
        process.removeListener(event, listener);
      }
    }
  }
};
removeAnchorListeners();
const connected = Object.getOwnPropertyDescriptor(process, "connected");

beforeEach(() => {
  vi.useFakeTimers();
  mockProcessPlatform("darwin");
  Object.defineProperty(process, "connected", { configurable: true, value: true });
  io.frames = [];
  io.subscriptions = [];
  io.live = new Set([1236, 1237]);
  io.denyKill = false;
  io.denyTerm = false;
  io.identityUnavailable = false;
  io.finish.mockReset();
  io.drain.mockImplementation((signal?: string) => {
    if (signal) {
      if (io.denyTerm) {
        throw new Error("SIGTERM failed (EPERM)");
      }
      io.live.clear();
    }
    return io.live.size === 0;
  });
});
afterEach(() => {
  removeAnchorListeners();
  io.socket?.removeAllListeners();
  io.socket?.destroy();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (connected) {
    Object.defineProperty(process, "connected", connected);
  } else {
    Reflect.deleteProperty(process, "connected");
  }
});

async function fixture(nativeOwner = false) {
  const command = createStubChild();
  const lineage = new PassThrough();
  Object.defineProperty(command.child, "stdio", {
    configurable: true,
    value: [...command.child.stdio, lineage],
  });
  io.spawn.mockImplementation(() => {
    queueMicrotask(() => command.child.emit("spawn"));
    return command.child;
  });
  const delivered: Array<{ pid: number; signal: unknown; at: number }> = [];
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    delivered.push({ pid, signal, at: Date.now() });
    if (pid === 1236 && signal === "SIGTERM" && io.denyTerm) {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    }
    if (pid === 1236 && signal === "SIGKILL") {
      if (io.denyKill) {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      }
      io.live.delete(pid);
    }
    return true;
  });
  runServiceChildGroupAnchor();
  process.emit("message", {
    type: "start",
    generation: "synthetic-owner",
    command: "synthetic-command",
    args: [],
    env: {},
    stdinMode: "inherit",
    controlFd: 3,
    acknowledgeClosing: true,
    releaseOnRootExit: true,
    retainOwnerOnRootExit: true,
    ...(nativeOwner ? { treeOwnership: "linux-subreaper" } : {}),
  });
  await vi.waitFor(() => expect(io.frames.some((frame) => frame.type === "ready")).toBe(true));
  command.emitExit(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(io.frames.some((frame) => frame.type === "survivors")).toBe(true);
  let sequence = 0;
  const send = async (payload: ServiceChildControlPayload) => {
    io.socket!.push(
      JSON.stringify({ ...payload, generation: "synthetic-owner", sequence: ++sequence }) + "\n",
    );
    await vi.advanceTimersByTimeAsync(0);
  };
  return { delivered, send, lineage };
}

it("retires on lineage EOF without leaving a timer that keeps the empty owner alive", async () => {
  const scheduled = vi.spyOn(globalThis, "setTimeout");
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  const { send, delivered, lineage } = await fixture();
  io.live.clear();
  lineage.end();
  await vi.advanceTimersByTimeAsync(0);
  const closing = io.frames.find((frame) => frame.type === "closing");
  expect(closing).toMatchObject({ reason: "lineage-closed" });
  expect(io.finish).not.toHaveBeenCalled();
  await send({ type: "closing-ack", closingSequence: closing!.sequence });
  expect(io.finish).toHaveBeenCalledWith(io.socket, 0);
  expect(delivered).toEqual([]);
  const refTimers = scheduled.mock.results.flatMap((result) =>
    result.type === "return" &&
    result.value.hasRef() &&
    !cleared.mock.calls.some(([timer]) => timer === result.value)
      ? [result.value]
      : [],
  );
  expect(refTimers).toEqual([]);
});

it("serializes accepted target cleanup before giving remaining group members their full TERM grace", async () => {
  const { send, delivered } = await fixture();
  await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
  await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
  await send({ type: "cancel", signal: "SIGTERM" });
  expect(delivered.map(({ pid, signal }) => [pid, signal])).toEqual([[1236, "SIGTERM"]]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(delivered.map(({ pid, signal }) => [pid, signal])).toEqual([
    [1236, "SIGTERM"],
    [1236, "SIGKILL"],
    [0, "SIGTERM"],
  ]);
  const broadcastAt = delivered.at(-1)!.at;
  await vi.advanceTimersByTimeAsync(4_999);
  expect(delivered.filter(({ pid, signal }) => pid === 0 && signal === "SIGKILL")).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(delivered.at(-1)).toEqual({ pid: 0, signal: "SIGKILL", at: broadcastAt + 5_000 });
});

it.each(["control-retained", "control-lost"] as const)(
  "keeps uncertain custody without signaling siblings after %s",
  async (mode) => {
    const { send, delivered } = await fixture();
    io.denyKill = true;
    await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
    await send({ type: "cancel", signal: "SIGTERM" });
    if (mode === "control-lost") {
      io.socket!.destroy();
    }
    await vi.advanceTimersByTimeAsync(7_000);
    if (mode === "control-retained") {
      expect(io.frames).toContainEqual(
        expect.objectContaining({
          type: "stop-result",
          outcome: expect.objectContaining({ status: "uncertain" }),
        }),
      );
      const uncertain = io.frames.find((frame) => frame.type === "stop-result")!;
      const before = io.frames.length;
      process.emit("SIGTERM");
      await vi.advanceTimersByTimeAsync(0);
      expect(io.frames).toHaveLength(before);
      await send({ type: "cancel", signal: "SIGTERM" });
      await vi.advanceTimersByTimeAsync(7_000);
      expect(io.frames.slice(before)).toContainEqual(
        expect.objectContaining({ type: "stop-result", outcome: uncertain.outcome }),
      );
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(delivered.map(({ pid, signal }) => [pid, signal])).toEqual([
      [1236, "SIGTERM"],
      [1236, "SIGKILL"],
      ...(mode === "control-retained" ? [[1236, "SIGKILL"]] : []),
    ]);
    expect(io.frames.some((frame) => frame.type === "closing")).toBe(false);
    expect(io.finish).not.toHaveBeenCalled();
    io.live.delete(1236);
    await vi.advanceTimersByTimeAsync(100);
    expect(delivered.at(-1)).toMatchObject({ pid: 0, signal: "SIGTERM" });
  },
);

it("joins a whole Stop that already reserved group TERM", async () => {
  const { send, delivered } = await fixture();
  await send({ type: "cancel", signal: "SIGTERM" });
  await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
  expect(delivered.map(({ pid, signal }) => [pid, signal])).toEqual([[0, "SIGTERM"]]);
});

it.each(["request Stop", "target Stop"] as const)(
  "retries an unconfirmed manual target during %s without shortening sibling grace",
  async (retry) => {
    const { send, delivered } = await fixture();
    io.denyKill = true;
    await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
    await send({ type: "cancel", signal: "SIGTERM" });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(io.frames).toContainEqual(
      expect.objectContaining({
        type: "stop-result",
        outcome: expect.objectContaining({ status: "uncertain" }),
      }),
    );
    io.denyKill = false;
    await send(
      retry === "request Stop"
        ? { type: "cancel", signal: "SIGTERM" }
        : { type: "target-stop", target: { pid: 1236, startTime: 100 } },
    );
    await vi.advanceTimersByTimeAsync(5_100);
    expect(delivered.map(({ pid, signal }) => [pid, signal])).toEqual([
      [1236, "SIGTERM"],
      [1236, "SIGKILL"],
      [1236, "SIGKILL"],
      [0, "SIGTERM"],
    ]);
    expect(io.live.has(1236)).toBe(false);
    expect(io.live.has(1237)).toBe(true);
    const broadcastAt = delivered.at(-1)!.at;
    await vi.advanceTimersByTimeAsync(broadcastAt + 4_999 - Date.now());
    expect(delivered.some(({ pid, signal }) => pid === 0 && signal === "SIGKILL")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered.at(-1)).toEqual({ pid: 0, signal: "SIGKILL", at: broadcastAt + 5_000 });
  },
);

it.each(["unreadable identity", "denied signals", "denied KILL"] as const)(
  "retries after %s without resending delivered TERM",
  async (failure) => {
    const { send, delivered } = await fixture();
    io.denyKill = failure !== "unreadable identity";
    io.denyTerm = failure === "denied signals";
    await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
    io.identityUnavailable = failure === "unreadable identity";
    await vi.advanceTimersByTimeAsync(7_000);
    expect(io.frames).toContainEqual(
      expect.objectContaining({
        type: "target-stop-result",
        requestSequence: 1,
        outcome: expect.objectContaining({ status: "uncertain" }),
      }),
    );
    await send({ type: "release" });
    expect(io.frames.some((frame) => frame.type === "released")).toBe(false);
    io.identityUnavailable = false;
    io.denyKill = false;
    io.denyTerm = false;
    await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
    await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(io.frames).toContainEqual(
      expect.objectContaining({
        type: "target-stop-result",
        requestSequence: 3,
        outcome: { status: "stopped" },
      }),
    );
    const attempts = [
      [1236, "SIGTERM"],
      [1236, "SIGKILL"],
    ];
    if (failure === "denied signals") {
      attempts.unshift([1236, "SIGTERM"], [1236, "SIGKILL"]);
    }
    if (failure === "denied KILL") {
      attempts.splice(1, 0, [1236, "SIGKILL"]);
    }
    expect(delivered.map(({ pid, signal }) => [pid, signal])).toEqual(attempts);
    expect(io.live.has(1236)).toBe(false);
    expect(io.live.has(1237)).toBe(true);
  },
);

it("does not accumulate wake subscriptions while an unconfirmed target retains custody", async () => {
  const { send, delivered } = await fixture();
  io.denyKill = true;
  await send({ type: "target-stop", target: { pid: 1236, startTime: 100 } });
  await send({ type: "cancel", signal: "SIGTERM" });
  await vi.advanceTimersByTimeAsync(7_000);
  const pending = io.subscriptions.filter((entry) => entry.pending);
  const before = pending.map((entry) => entry.count);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pending.map((entry) => entry.count)).toEqual(before);
  expect(delivered.some(({ pid }) => pid === 0)).toBe(false);
  await send({ type: "cancel", signal: "SIGKILL" });
  expect(delivered.at(-1)).toMatchObject({ pid: 0, signal: "SIGKILL" });
});

it("restarts failed native cleanup on a later Stop without releasing custody", async () => {
  const { send, lineage } = await fixture(true);
  lineage.end();
  io.denyTerm = true;
  await send({ type: "cancel", signal: "SIGTERM" });
  expect(io.frames).toContainEqual(
    expect.objectContaining({
      type: "stop-result",
      outcome: { status: "uncertain", reason: "SIGTERM failed (EPERM)" },
    }),
  );
  await send({ type: "release" });
  expect(io.frames.some((frame) => frame.type === "closing" || frame.type === "released")).toBe(
    false,
  );
  io.denyTerm = false;
  await send({ type: "cancel", signal: "SIGTERM" });
  expect(io.live.size).toBe(0);
  const closing = io.frames.find((frame) => frame.type === "closing");
  expect(closing).toMatchObject({ descendantsReaped: true });
  await send({ type: "closing-ack", closingSequence: closing!.sequence });
  expect(io.finish).toHaveBeenCalledWith(io.socket, 0);
});

it("replays timed native uncertainty without restarting its ongoing drain", async () => {
  const { send, lineage } = await fixture(true);
  lineage.end();
  io.drain.mockImplementation(() => io.live.size === 0);
  await send({ type: "cancel", signal: "SIGTERM" });
  await vi.advanceTimersByTimeAsync(7_000);
  const uncertain = io.frames.find((frame) => frame.type === "stop-result");
  expect(uncertain).toMatchObject({
    outcome: { status: "uncertain", reason: "Command descendants did not exit after SIGKILL" },
  });
  const before = io.frames.length;
  const drained = io.drain.mock.calls.length;
  process.emit("SIGTERM");
  await vi.advanceTimersByTimeAsync(0);
  expect(io.frames).toHaveLength(before);
  await send({ type: "cancel", signal: "SIGTERM" });
  expect(io.frames.slice(before)).toContainEqual(
    expect.objectContaining({ type: "stop-result", outcome: uncertain!.outcome }),
  );
  expect(io.drain.mock.calls).toHaveLength(drained);
  await vi.advanceTimersByTimeAsync(10);
  expect(io.drain.mock.calls).toHaveLength(drained + 1);
  expect(io.frames.some((frame) => frame.type === "closing")).toBe(false);
  io.live.clear();
  await vi.advanceTimersByTimeAsync(10);
  const closing = io.frames.find((frame) => frame.type === "closing");
  expect(closing).toMatchObject({ descendantsReaped: true });
  await send({ type: "closing-ack", closingSequence: closing!.sequence });
  expect(io.finish).toHaveBeenCalledWith(io.socket, 0);
});

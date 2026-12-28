import { afterEach, beforeEach, expect, it } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
} from "../../../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { resetAgentEventsForTest } from "../../../infra/agent-events.js";
import {
  enqueueCommandInLane,
  getCommandLaneSnapshot,
  getTotalQueueSize,
  listCommandLaneTotals,
  setCommandLaneConcurrency,
} from "../../../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../../../process/command-queue.test-support.js";
import type { CommandQueueEnqueueFn } from "../../../process/command-queue.types.js";
import { CommandLane } from "../../../process/lanes.js";
import { createTestPreparedRunAdmission } from "../../admitted-run-context.test-support.js";
import { withLocalSessionPlacementTurnSettlement } from "../../session-placement-admission.js";
import { subagentRuns } from "../../subagents/registry/subagent-registry-memory.js";
import type { SubagentRunRecord } from "../../subagents/registry/subagent-registry.types.js";
import {
  prepareSubagentTaskLaunch,
  prepareSubagentTaskWake,
  registerSubagentTask,
  resolveSubagentTaskExecution,
  transferSubagentTask,
} from "../../subagents/registry/subagent-task-capacity.js";
import { resolveGlobalLane } from "../lanes.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";
import { createLaneControllerFixture } from "./lane-controller.test-support.js";

function turn(runId: string, sessionKey = "agent:main:dashboard:" + runId) {
  const preparedRunAdmission = createTestPreparedRunAdmission(runId);
  return {
    runId,
    sessionKey,
    sessionId: sessionKey + "-session",
    preparedRunAdmission,
    operationalRunInstance: preparedRunAdmission.operationalRunInstance,
  };
}
type Turn = ReturnType<typeof turn>;
function spawn(parent: Turn, id: string, cap: number | undefined, visible = false) {
  const child = turn(id, "agent:main:" + (visible ? "dashboard:" : "subagent:") + id);
  using launch = prepareSubagentTaskLaunch(cap, parent.sessionKey, parent, parent.runId);
  launch?.bind(id, child.sessionKey, child.sessionId);
  const entry: SubagentRunRecord = {
    runId: id,
    taskRunId: id,
    childSessionKey: child.sessionKey,
    childSessionIdentity: { sessionId: child.sessionId },
    requesterTurnRunId: parent.runId,
    controllerSessionKey: parent.sessionKey,
    requesterSessionKey: "agent:main:delivery",
    requesterDisplayKey: "delivery",
    createdAt: 1,
    task: id,
    cleanup: "keep",
    execution: { status: "running" },
  };
  subagentRuns.set(id, entry);
  registerSubagentTask(entry);
  return { ...child, entry, visible, callerUsesTaskSlot: launch?.callerUsesTaskSlot };
}
type Child = ReturnType<typeof spawn>;
function run(
  child: Child,
  cap: number | undefined,
  work: () => Promise<unknown>,
  options: { signal?: AbortSignal; queued?: () => void; enqueue?: CommandQueueEnqueueFn } = {},
) {
  const { sessionId, sessionKey, runId, preparedRunAdmission } = child;
  const spawnedBy = child.entry.controllerSessionKey;
  const lane = child.visible ? undefined : CommandLane.Subagent;
  const { controller } = createLaneControllerFixture(
    {
      sessionId,
      sessionKey,
      runId,
      preparedRunAdmission,
      spawnedBy,
      lane,
      config: { agents: { defaults: { subagents: { maxConcurrentPerTask: cap } } } },
      abortSignal: options.signal,
      enqueue: options.enqueue,
      workspaceDir: ".",
      sessionFile: sessionId,
      sessionPersistence: "detached",
      prompt: "test",
      timeoutMs: 10_000,
    },
    {
      globalLane: resolveGlobalLane(lane, { sessionId, sessionKey, spawnedBy }),
      configureRuntime: false,
    },
  );
  return controller.enqueueGlobal(
    async () => {
      await work();
      return { meta: { durationMs: 1 } };
    },
    { onQueued: options.queued },
  );
}
function execution(actor: Turn) {
  return resolveSubagentTaskExecution(
    actor.operationalRunInstance,
    actor.sessionKey,
    actor.sessionId,
  );
}

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  resetAgentEventsForTest();
  resetCommandQueueStateForTest();
  setCommandLaneConcurrency(CommandLane.Subagent, 2);
});
afterEach(() => {
  const remaining = getTotalQueueSize();
  const lanes = listCommandLaneTotals().filter(({ lane }) => lane.startsWith("subagent:"));
  resetCommandQueueStateForTest();
  subagentRuns.clear();
  clearRuntimeConfigSnapshot();
  expect(remaining).toBe(0);
  expect(lanes).toEqual([]);
});

it.each([
  [undefined, 4],
  [2, 2],
  [3, 3],
] as const)(
  "limits siblings' descendants per task (%s) while another root drains",
  async (cap, expected) => {
    const a = turn("a"),
      b = turn("b");
    const left = spawn(a, "p", cap, true),
      q = spawn(a, "q", cap);
    const release = { a: createDeferred(), b: createDeferred() };
    const live = { p: 0, q: 0, b: 0 };
    const peak = { a: 0, b: 0, total: 0 };
    const starts: string[] = [];
    const submitted: Promise<void>[] = [];
    function leaves(parent: Turn, name: keyof typeof live) {
      return Promise.all(
        [1, 2, 3].map((index) => {
          const job = spawn(parent, name + index, cap);
          const seen = createDeferred();
          submitted.push(seen.promise);
          return run(
            job,
            cap,
            async () => {
              starts.push(job.runId);
              live[name]++;
              peak.a = Math.max(peak.a, live.p + live.q);
              peak.b = Math.max(peak.b, live.b);
              peak.total = Math.max(peak.total, live.p + live.q + live.b);
              seen.resolve();
              await release[name === "b" ? "b" : "a"].promise;
              live[name]--;
            },
            { queued: seen.resolve },
          );
        }),
      );
    }
    const parents = (
      [
        [left, "p"],
        [q, "q"],
      ] as const
    ).map(([actor, name]) => {
      const parked = createDeferred();
      const task = run(actor, cap, async () => {
        const jobs = leaves(actor, name);
        await outsideExecutionCapacity(() => {
          parked.resolve();
          return jobs;
        });
      });
      return { parked, task };
    });
    await Promise.all(
      parents.map((p) =>
        awaitGateBeforeSettlement(p.parked.promise, p.task, "parent did not reach wait"),
      ),
    );
    const independent = leaves(b, "b");
    try {
      await Promise.all(submitted);
      await nextEventLoopTurn();
      expect(live.p + live.q).toBe(expected);
      expect(live.b).toBe(2);
      expect(Math.max(live.p, live.q)).toBeLessThanOrEqual(2);
      release.b.resolve();
      await independent;
      expect(live.p + live.q).toBe(expected);
    } finally {
      release.a.resolve();
      release.b.resolve();
      await Promise.all([...parents.map((p) => p.task), independent]);
    }
    expect(peak).toEqual({ a: expected, b: 2, total: expected + 2 });
    for (const id of ["p", "q", "b"]) {
      expect(starts.filter((item) => item.startsWith(id))).toEqual([id + 1, id + 2, id + 3]);
    }
  },
);

it.each(["main", "injected", "cancel"] as const)(
  "keeps a visible first turn behind the selected queue (%s)",
  async (mode) => {
    const lane = mode === "injected" ? "custom-visible" : CommandLane.Main;
    const held = createDeferred(),
      decided = createDeferred();
    const stop = new AbortController();
    const parent = turn("root"),
      child = spawn(parent, "visible", 2, true);
    const budget = execution(child)!.capacity;
    const blocking = enqueueCommandInLane(lane, () => held.promise);
    const starts: number[] = [];
    const pending = run(
      child,
      2,
      async () => {
        starts.push(budget.active);
        decided.resolve();
      },
      {
        signal: stop.signal,
        queued: decided.resolve,
        enqueue:
          mode === "injected" ? (work, opts) => enqueueCommandInLane(lane, work, opts) : undefined,
      },
    );
    try {
      await awaitGateBeforeSettlement(decided.promise, pending, "no admission decision");
      expect(starts).toEqual([]);
      expect(getCommandLaneSnapshot(lane)).toMatchObject({ activeCount: 1, queuedCount: 1 });
      expect(budget).toMatchObject({ active: 0, waiting: new Map([[lane, 1]]) });
      if (mode === "cancel") {
        stop.abort();
        await expect(pending).rejects.toBe(stop.signal.reason);
      }
    } finally {
      held.resolve();
      await blocking;
      if (!stop.signal.aborted) {
        await pending;
      }
    }
    expect(starts).toEqual(mode === "cancel" ? [] : [1]);
    expect(budget).toMatchObject({ active: 0, waiting: new Map() });
  },
);

it.each([false, true])(
  "releases one slot to a grandchild and requeues once behind older work (cancel: %s)",
  async (cancel) => {
    setCommandLaneConcurrency(CommandLane.Subagent, 1);
    const root = turn("a"),
      parent = spawn(root, "p", 1, true);
    const stop = new AbortController();
    const running = createDeferred(),
      finish = createDeferred(),
      requeued = createDeferred();
    const ahead = createDeferred(),
      olderQueued = createDeferred(),
      done = createDeferred();
    const order: string[] = [];
    const pending = run(
      parent,
      1,
      async () => {
        order.push("parent");
        const submitted = createDeferred();
        const grandchild = spawn(parent, "g", 1);
        const child = run(
          grandchild,
          1,
          async () => {
            order.push("child");
            running.resolve();
            await finish.promise;
          },
          { queued: submitted.resolve },
        );
        await submitted.promise;
        expect(parent.callerUsesTaskSlot).toBe(false);
        expect(grandchild.callerUsesTaskSlot).toBe(true);
        await outsideExecutionCapacity(() => child);
        expect(getCommandLaneSnapshot(CommandLane.Main).activeCount).toBe(1);
        order.push("resume");
      },
      { signal: stop.signal, queued: requeued.resolve },
    );
    await awaitGateBeforeSettlement(running.promise, pending, "parent did not yield to the child");
    expect(getCommandLaneSnapshot("subagent:" + root.sessionKey).activeCount).toBe(0);
    expect(getCommandLaneSnapshot(CommandLane.Main).activeCount).toBe(0);
    const older = run(
      spawn(parent, "h", 1),
      1,
      async () => {
        order.push("older");
        ahead.resolve();
        await done.promise;
      },
      { queued: olderQueued.resolve },
    );
    await olderQueued.promise;
    finish.resolve();
    await awaitGateBeforeSettlement(
      Promise.all([ahead.promise, requeued.promise]),
      pending,
      "parent resumed out of order",
    );
    expect(order).toEqual(["parent", "child", "older"]);
    if (cancel) {
      stop.abort();
      await expect(pending).rejects.toBe(stop.signal.reason);
    }
    done.resolve();
    await older;
    if (!cancel) {
      await pending;
    }
    await run(spawn(root, "refill", 1), 1, async () => order.push("refill"));
    expect(order).toEqual(["parent", "child", "older", ...(cancel ? [] : ["resume"]), "refill"]);
    expect(execution(parent)?.capacity).toMatchObject({ active: 0, waiting: new Map() });
  },
);

it("keeps task custody across native and root wake replacements, not new tasks in the same chat", async () => {
  const root = turn("first"),
    parent = spawn(root, "p", 1);
  const initial = execution(parent)!;
  const next = turn("resumed", parent.sessionKey);
  const successor = {
    ...parent.entry,
    runId: next.runId,
    generation: 2,
    requesterTurnRunId: undefined,
  };
  subagentRuns.set(next.runId, successor);
  transferSubagentTask(parent.entry, successor);
  expect(execution(next)?.capacity).toBe(initial.capacity);
  expect(execution(spawn(next, "nested", 1, true))?.capacity).toBe(initial.capacity);
  successor.requesterSettleWake = {
    status: "pending",
    attemptCount: 0,
    requesterYieldBatch: true,
    requesterRunId: root.runId,
  };
  const wake = turn("wake", root.sessionKey);
  expect(prepareSubagentTaskWake([successor], "wrong", "agent:main:delivery")).toBeUndefined();
  using link = prepareSubagentTaskWake([successor], wake.runId, wake.sessionKey);
  expect(link).toBeDefined();
  expect(prepareSubagentTaskWake([successor], wake.runId, wake.sessionKey)).toBeUndefined();
  expect(() =>
    prepareSubagentTaskWake([successor], wake.runId, wake.sessionKey, "other-session"),
  ).toThrow("already owns");
  expect(execution(wake)).toBeUndefined();
  expect(execution(spawn(wake, "continued", 1))?.capacity).toBe(initial.capacity);
  const fresh = turn("later", root.sessionKey);
  expect(execution(spawn(fresh, "other", 1))?.capacity).not.toBe(initial.capacity);
  const newTask = { ...successor, runId: "new", taskRunId: "new" };
  subagentRuns.set(newTask.runId, newTask);
  transferSubagentTask(successor, newTask);
  expect(execution(turn("new", parent.sessionKey))).toBeUndefined();
  expect(execution(turn(next.runId, "agent:main:delivery"))).toBeUndefined();
  expect(
    execution({ ...turn(next.runId, next.sessionKey), sessionId: "replaced" }),
  ).toBeUndefined();
});

it("covers pre-registration dispatch, closes failed launches and rejects stale callbacks", () => {
  const root = turn("root"),
    child = turn("initial");
  const launch = prepareSubagentTaskLaunch(1, root.sessionKey, root, root.runId)!;
  launch.bind(child.runId, child.sessionKey, child.sessionId);
  expect(execution(child)?.lane).toBe("subagent:" + root.sessionKey);
  launch[Symbol.dispose]();
  expect(execution(turn(child.runId, child.sessionKey))).toBeUndefined();
  expect(() => launch.bind("late", child.sessionKey)).toThrow("no longer available");
  expect(() => prepareSubagentTaskLaunch(1, root.sessionKey, root, "unrelated")).toThrow(
    "current controller",
  );
});

it.each([
  { cap: undefined, visible: true, blocked: false },
  { cap: 1, visible: true, blocked: true },
  { cap: 2, visible: true, blocked: false },
  { cap: 2, visible: false, blocked: true },
] as const)(
  "preserves direct CLI lane and task admission (visible=$visible, limit=$cap)",
  async ({ cap, visible, blocked }) => {
    setCommandLaneConcurrency(CommandLane.Subagent, 1);
    setRuntimeConfigSnapshot({
      agents: { defaults: { subagents: { maxConcurrentPerTask: cap } } },
    });
    const root = turn("root"),
      a = spawn(root, "a", cap),
      b = spawn(root, "b", cap, visible);
    const gate = createDeferred(),
      entered = createDeferred();
    const first = run(a, cap, async () => {
      entered.resolve();
      await gate.promise;
    });
    await awaitGateBeforeSettlement(entered.promise, first, "embedded turn did not start");
    let starts = 0;
    const cliOptions = {
      preparedRunAdmission: b.preparedRunAdmission,
      isFinalFallbackAttempt: true,
      lane: visible ? CommandLane.Main : CommandLane.Subagent,
    };
    const cli = withLocalSessionPlacementTurnSettlement(
      { runId: b.runId, sessionId: b.sessionId, sessionKey: b.sessionKey, agentId: "main" },
      async () => {
        starts++;
        return { meta: { durationMs: 1 } };
      },
      cliOptions,
    );
    try {
      if (cap === undefined) {
        await cli;
      } else {
        await nextEventLoopTurn();
      }
      expect(getCommandLaneSnapshot("subagent:" + root.sessionKey).queuedCount).toBe(
        blocked && !visible ? 1 : 0,
      );
      expect(getCommandLaneSnapshot(CommandLane.Main).queuedCount).toBe(blocked && visible ? 1 : 0);
      expect(starts).toBe(blocked ? 0 : 1);
    } finally {
      gate.resolve();
      await Promise.all([first, cli]);
    }
    expect(starts).toBe(1);
  },
);

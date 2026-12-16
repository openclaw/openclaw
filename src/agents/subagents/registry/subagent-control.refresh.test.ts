// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../../config/config.js";
import * as sessions from "../../../config/sessions/session-accessor.js";
import * as generations from "../../../config/sessions/session-delivery-generation.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../../../infra/agent-events.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import { runSessionMutation } from "../../../sessions/session-controller.lifecycle.js";
import { createEmbeddedRunHandle } from "../../embedded-agent-runner/runs.test-support.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { holdQueuedSwarmRun, releaseSwarmRun } from "../swarm/swarm-scheduler.js";
import * as killScope from "./subagent-control-kill-scope.js";
import { killSessionSubagentRuns } from "./subagent-control-kill.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "./subagent-control-native.test-support.js";
import * as killSession from "./subagent-control-session.js";
import {
  beginControlAdmission,
  controlController as controller,
  createControlRunFixture,
  enqueueControlRun,
  expectControlIdle,
} from "./subagent-control.fixtures.test-support.js";
import { killAllControlledSubagentRuns } from "./subagent-control.js";
import type { KillScope } from "./subagent-control.types.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import * as cleanup from "./subagent-registry-execution-cleanup.js";
import { captureSubagentRetainedWork } from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import * as registryState from "./subagent-registry-state.js";
import { type registerSubagentRun, startQueuedSubagentRun } from "./subagent-registry.js";
import { testing } from "./subagent-registry.test-helpers.js";
import { resolveSubagentSessionStatus } from "./subagent-session-metrics.js";

const fixture = useSubagentControlFixture();
const records = createControlRunFixture(() => fixture.stateDir);
const owner = "agent:main:main";
const sessionIdentity = (runId: string) => ({
  sessionId: `${runId}-session`,
  lifecycleRevision: `${runId}-revision`,
});
const writeSession = (runId: string, sessionKey: string, agentId = "main") =>
  records.writeSession(runId, sessionIdentity(runId).lifecycleRevision, {
    sessionKey,
    agentId,
  });
const registerRun = (
  runId: string,
  childSessionKey: string,
  requesterSessionKey: string,
  overrides: Partial<Parameters<typeof registerSubagentRun>[0]> = {},
) =>
  records.register(runId, undefined, {
    childSessionKey,
    sessionEntry: sessionIdentity(runId),
    requesterSessionKey,
    controllerSessionKey: requesterSessionKey,
    requesterDisplayKey: requesterSessionKey,
    collect: true,
    ...overrides,
  });

it("does not traverse or kill a stale root when the lifecycle rotates during preparation", async () => {
  const id = "rotating-root";
  const key = "agent:main:subagent:" + id;
  const child = "late-after-selection";
  const childKey = "agent:main:subagent:" + child;
  await writeSession(id, key);
  await writeSession(child, childKey);
  await registerRun(id, key, owner, { queued: true });
  const generation = getAgentEventLifecycleGeneration();
  const prepare = killSession.prepareSubagentKillSession;
  using prepared = vi
    .spyOn(killSession, "prepareSubagentKillSession")
    .mockImplementationOnce(async (...args) => {
      const session = await prepare(...args);
      await registerRun(child, childKey, key, { queued: true });
      rotateAgentEventLifecycleGeneration();
      return session;
    });
  using reads = vi.spyOn(registryState, "withSubagentRunReadSnapshot");
  const onCancelled = vi.fn();
  const result = await killAllControlledSubagentRuns({
    cfg: getRuntimeConfig(),
    controller,
    runs: [subagentRuns.get(id)!],
    onCancelled,
  });
  expect(getAgentEventLifecycleGeneration()).not.toBe(generation);
  expect(prepared.mock.calls.map((args) => args[1])).toEqual([key]);
  expect(
    reads.mock.calls.some((call) => {
      const scope = call[3];
      return scope !== "all" && "sessionKeys" in scope && scope.sessionKeys.includes(key);
    }),
  ).toBe(false);
  expect(result).toMatchObject({ status: "ok", killed: 0, labels: [] });
  expect(onCancelled).not.toHaveBeenCalled();
  for (const runId of [id, child]) {
    expect(subagentRuns.get(runId)?.execution.status).toBe("queued");
    expect(subagentRuns.get(runId)?.killIntent).toBeUndefined();
  }
});

it("finishes queued reconciliation and releases both sessions after pre-admission refusal", async () => {
  const queued = "drain-queued";
  const sibling = "drain-sibling";
  const key = (id: string) => "agent:main:subagent:" + id;
  for (const id of [queued, sibling]) {
    await writeSession(id, key(id));
    await registerRun(id, key(id), owner, { queued: true });
  }
  const removed = vi.fn(async () => {});
  enqueueControlRun("drain-group", queued, ["drain-blocker"], async () => {}, {
    onRemoved: removed,
  });
  const reservation = holdQueuedSwarmRun(queued)!;
  const refusal = new Error("revoked before admission");
  const released: string[] = [];
  const prepare = killSession.prepareSubagentKillSession;
  let revoked = false;
  let drained = 0;
  using _ = vi
    .spyOn(killSession, "prepareSubagentKillSession")
    .mockImplementation(async (...args) => {
      const session = await prepare(...args);
      return {
        ...session,
        prepareRead() {
          if (args[1] === key(sibling) && !revoked) {
            const row = subagentRuns.get(queued)!;
            const killedAt = Date.now();
            subagentRuns.set(queued, {
              ...row,
              execution: { status: "terminal", endedAt: killedAt },
              endedReason: SUBAGENT_ENDED_REASON_KILLED,
              killReconciliation: { killedAt },
            });
            reservation.withdraw();
            revoked = true;
          }
          if (args[1] === key(queued) && revoked && drained < 2) {
            return Promise.resolve().then(() => {
              drained++;
            });
          }
          return session.prepareRead();
        },
        async release() {
          await session.release();
          released.push(args[1]);
        },
      };
    });
  const beforeKill = vi.fn(() => true);
  try {
    const stop = killAllControlledSubagentRuns({
      cfg: getRuntimeConfig(),
      controller,
      runs: [subagentRuns.get(queued)!, subagentRuns.get(sibling)!],
      beforeKill,
      assertCurrent() {
        if (revoked) {
          throw refusal;
        }
      },
    });
    await expect.soft(stop).rejects.toBe(refusal);
    expect(beforeKill).not.toHaveBeenCalled();
    expect(removed).toHaveBeenCalledExactlyOnceWith("cancelled");
    expect.soft(drained).toBe(2);
    expect(released.toSorted()).toEqual([key(queued), key(sibling)]);
    expect(subagentRuns.get(sibling)?.execution.status).toBe("queued");
  } finally {
    await reservation.release();
    releaseSwarmRun("drain-blocker");
  }
});

it("promotes a deferred root when a sibling preparation publishes a late completion", async () => {
  const key = (id: string) => "agent:main:subagent:" + id;
  for (const id of ["deferred", "sibling"]) {
    await writeSession(id, key(id));
    await registerRun(id, key(id), owner, { queued: id === "sibling" });
  }
  const publish = (late: boolean) =>
    mutateSubagentRuns(["deferred"], (rows) => {
      const row = rows.get("deferred")!;
      return {
        value: undefined,
        postimages: new Map([
          [
            row.runId,
            {
              ...row,
              execution: { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } },
              lateExecCompletion: late ? { runId: "late-command" } : undefined,
            },
          ],
        ]),
      };
    });
  await publish(false);
  const original = subagentRuns.get("deferred")!;
  const prepare = killSession.prepareSubagentKillSession;
  const prepared: string[] = [];
  using _ = vi
    .spyOn(killSession, "prepareSubagentKillSession")
    .mockImplementation(async (...args) => {
      prepared.push(args[1]);
      const session = await prepare(...args);
      if (args[1] === key("sibling")) {
        await publish(true);
      }
      return session;
    });
  const result = await killAllControlledSubagentRuns({
    cfg: getRuntimeConfig(),
    controller,
    runs: [original, subagentRuns.get("sibling")!],
    deferInertRoots: true,
    suppressTaskDelivery: true,
  });
  expect(prepared).toEqual([key("sibling"), key("deferred")]);
  expect(result).toMatchObject({ status: "ok", killed: 1, continuationRetired: true });
  expect(subagentRuns.get("sibling")?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
  expect(original.lateExecCompletion).toBeUndefined();
  expect(subagentRuns.get("deferred")?.lateExecCompletion?.settled).toBe(true);
});

it("ignores a missing controller row during reset discovery", async () => {
  const run = createSubagentRunRecord({
    runId: "history-root",
    endedAt: 2,
    createdAt: 1,
    requesterSessionKey: owner,
  });
  const live = "missing-row-sibling";
  const key = "agent:main:subagent:" + live;
  await writeSession(live, key);
  await registerRun(live, key, owner, { queued: true });
  subagentRuns.set(run.runId, run);
  subagentRuns.readLookup.set("absent", {
    ...run,
    runId: "absent",
    controllerSessionKey: run.childSessionKey,
  });
  try {
    expect(
      await killSessionSubagentRuns({
        cfg: getRuntimeConfig(),
        sessionKey: owner,
        agentId: "main",
      }),
    ).toMatchObject({ status: "ok", killed: 1 });
    expect(subagentRuns.get(live)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
  } finally {
    subagentRuns.readLookup.set("absent", undefined);
  }
});

it("uses one work-index selection and no per-row retention scans on a 4096-row sweep", async () => {
  let reads = 0;
  for (let i = 0; i < 4096; i++) {
    const runId = "settled-" + i;
    subagentRuns.set(
      runId,
      createSubagentRunRecord({
        runId,
        childSessionKey: "agent:main:subagent:" + runId,
        expectsCompletionMessage: false,
        createdAt: 1,
        cleanupCompletedAt: 2,
        execution: {
          status: "terminal",
          get endedAt() {
            reads++;
            return 2;
          },
        },
      }),
    );
  }
  using selection = vi.spyOn(subagentRuns.workIndex, "sweepCandidates");
  using retention = vi.spyOn(cleanup, "captureSubagentRetainedWork");
  reads = 0;
  const start = performance.now();
  const slice = new Promise<number>((resolve) => {
    setImmediate(() => resolve(performance.now() - start));
  });
  await testing.sweepOnceForTests();
  const sliceMs = await slice;
  expect(selection).toHaveBeenCalledTimes(1);
  expect(retention).not.toHaveBeenCalled();
  expect(reads).toBe(0);
  expect(sliceMs).toBeLessThan(250);
  expect(subagentRuns.size).toBe(4096);
  console.info({ sweepReads: reads, sweepSliceMs: sliceMs });
});

it("propagates a live exit back through a cycle but not into an inert sibling", () => {
  const add = (id: string, parent: string) => {
    const run = createSubagentRunRecord({
      runId: id,
      childSessionKey: "agent:main:subagent:" + id,
      controllerSessionKey: "agent:main:subagent:" + parent,
      endedAt: 2,
      createdAt: 1,
    });
    subagentRuns.set(id, run);
    return run;
  };
  const a = add("a", "b");
  const b = add("b", "a");
  const inert = add("inert", "a");
  const exit = add("exit", "b");
  expect(captureSubagentRetainedWork()(a)).toBe(false);
  subagentRuns.set(exit.runId, { ...exit, generation: 2, execution: { status: "queued" } });
  const retained = captureSubagentRetainedWork();
  expect([a, b, inert, exit].map(retained)).toEqual([true, true, false, false]);
  subagentRuns.delete(exit.runId);
  expect(captureSubagentRetainedWork()(b)).toBe(false);
});

it("rejects a revoked reset during discovery and stops the original child on a fresh retry", async () => {
  const id = "revoked-discovery";
  const key = "agent:main:subagent:" + id;
  await writeSession(id, key);
  await registerRun(id, key, owner, { queued: true });
  const prepare = killSession.prepareSubagentKillSession;
  let revoked = false;
  vi.spyOn(killSession, "prepareSubagentKillSession").mockImplementationOnce(async (...args) => {
    const session = await prepare(...args);
    revoked = true;
    return session;
  });
  const params = { cfg: getRuntimeConfig(), sessionKey: owner, agentId: "main" };
  await expect(
    killSessionSubagentRuns({
      ...params,
      assertCurrent() {
        if (revoked) {
          throw new Error("Reset generation revoked");
        }
      },
    }),
  ).rejects.toThrow("Reset generation revoked");
  expect(subagentRuns.get(id)?.execution.status).toBe("queued");
  expect(subagentRuns.get(id)?.killIntent).toBeUndefined();
  expect(await killSessionSubagentRuns(params)).toMatchObject({ status: "ok", killed: 1 });
  expect(subagentRuns.get(id)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
});

it.each([0, 20_000])(
  "stops a live tree without visiting %i unrelated terminal runs",
  async (history) => {
    const tree = [
      ["root", owner],
      ["branch", "agent:main:subagent:root"],
      ["sibling", "agent:main:subagent:root"],
      ["nested", "agent:main:subagent:branch"],
      ["leaf", "agent:main:subagent:nested"],
    ] as const;
    for (const [id, parent] of tree) {
      const key = `agent:main:subagent:${id}`;
      await writeSession(id, key);
      await registerRun(id, key, parent, { queued: true });
    }
    const lateKey = "agent:main:subagent:late";
    await writeSession("late", lateKey);
    const root = subagentRuns.get("root")!;
    for (let i = 0; i < history; i++) {
      const runId = `unrelated-${i}`;
      subagentRuns.set(runId, {
        runId,
        childSessionKey: `agent:main:subagent:${runId}`,
        requesterSessionKey: "agent:main:history",
        requesterAgentId: "main",
        requesterDisplayKey: "Synthetic history",
        task: "Completed synthetic work",
        cleanup: "keep",
        createdAt: 1,
        execution: { status: "terminal", startedAt: 1, endedAt: 2 },
      });
    }
    const visit = { enumerated: 0, fetched: 0, unrelated: 0 };
    const values = subagentRuns.values.bind(subagentRuns);
    const entries = subagentRuns.entries.bind(subagentRuns);
    const get = subagentRuns.get.bind(subagentRuns);
    function count(runId: string, kind: "enumerated" | "fetched") {
      visit[kind]++;
      if (runId.startsWith("unrelated-")) {
        visit.unrelated++;
      }
    }
    const counters = [
      vi.spyOn(subagentRuns, "values").mockImplementation(function* () {
        for (const row of values()) {
          count(row.runId, "enumerated");
          yield row;
        }
        return undefined;
      }),
      vi.spyOn(subagentRuns, Symbol.iterator).mockImplementation(function* () {
        for (const row of entries()) {
          count(row[0], "enumerated");
          yield row;
        }
        return undefined;
      }),
      vi.spyOn(subagentRuns, "get").mockImplementation((id) => {
        const row = get(id);
        if (row) {
          count(id, "fetched");
        }
        return row;
      }),
    ];
    const result = await killAllControlledSubagentRuns({
      cfg: getRuntimeConfig(),
      controller,
      runs: [root],
      beforeKill: async () => {
        await registerRun("late", lateKey, "agent:main:subagent:leaf", { queued: true });
        return true;
      },
    }).finally(() => {
      counters.forEach((counter) => counter.mockRestore());
    });
    const labels = ["root", "branch", "nested", "leaf", "late", "sibling"];
    expect(result).toMatchObject({ status: "ok", killed: labels.length, labels });
    for (const id of labels) {
      expect(subagentRuns.get(id)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
    }
    expect(visit).toMatchObject({ enumerated: 0, unrelated: 0 });
  },
);

it.for(["complete", "reject undefined", "native failure"] as const)(
  "coalesces or retires refresh batches in the enclosing scope before %s",
  async (completion, { signal }) => {
    const rootKey = "agent:main:subagent:refresh-root";
    const sharedRawKey = completion === "complete";
    const nativeFailure = completion === "native failure";
    const failure = new SqliteWorkerError("discovery outcome unknown", "outcome-unknown");
    if (sharedRawKey) {
      const cfg = getRuntimeConfig();
      setRuntimeConfigSnapshot({
        ...cfg,
        agents: {
          ...cfg.agents,
          ownership: "explicit",
          entries: { main: {}, research: {} },
        },
      });
    }
    const agentId = (id: string) => (sharedRawKey && id === "second" ? "research" : "main");
    const key = (id: string) =>
      id === "root" ? rootKey : sharedRawKey ? "global" : "agent:main:subagent:refresh-" + id;
    const register = (id: string) =>
      registerRun("refresh-" + id, key(id), id === "root" ? owner : rootKey, {
        childAgentId: agentId(id),
        requesterDisplayKey: "main",
        ...(nativeFailure && id === "root" ? { controllerSessionKey: undefined } : {}),
      });
    for (const id of ["root", "first", "second"]) {
      await writeSession("refresh-" + id, key(id), agentId(id));
    }
    await register("root");
    const lane = new AsyncLocalStorage<string>();
    const ready = createDeferred<KillScope>();
    const finishRun = createDeferred();
    const runFinishing = createDeferred();
    const entered = Array.from({ length: 2 }, () => createDeferred());
    const gates = Array.from({ length: 2 }, () => createDeferred());
    const contexts: Array<string | undefined> = [];
    const accepted: Array<Promise<number>> = [];
    let observing = false;
    let finalReadSettled = false;
    let publishedBeforeJoin = false;
    let releasedBeforeJoin = false;
    let consumedSnapshots = 0;
    const release = () => {
      gates.forEach((gate) => gate.resolve());
      finishRun.resolve();
    };
    signal.addEventListener("abort", release, { once: true });
    const read = registryState.withSubagentRunReadSnapshot;
    vi.spyOn(registryState, "withSubagentRunReadSnapshot").mockImplementation(
      (runs, select, consume, scope) => {
        const observe =
          observing &&
          lane.getStore() !== undefined &&
          scope !== "all" &&
          "sessionKeys" in scope &&
          scope.sessionKeys.includes(rootKey);
        const index = observe ? contexts.push(lane.getStore()) - 1 : -1;
        return read(
          runs,
          select,
          (selection, snapshot) => {
            consumedSnapshots++;
            return consume(selection, snapshot);
          },
          scope,
        ).then(async (result) => {
          if (index >= 0 && index < gates.length) {
            entered[index]!.resolve();
            await gates[index]!.promise;
            if (nativeFailure && index === 0) {
              throw failure;
            }
            if (index === 1) {
              finalReadSettled = true;
            }
          }
          return result;
        });
      },
    );
    const prepare = killSession.prepareSubagentKillSession;
    vi.spyOn(killSession, "prepareSubagentKillSession").mockImplementation(async (...args) => {
      const session = await prepare(...args);
      return {
        ...session,
        release: async () => {
          releasedBeforeJoin ||= observing && !finalReadSettled;
          await session.release();
        },
      };
    });
    const stopped = lane.run("kill-scope", () =>
      killScope.withSubagentKillScope(
        { cfg: getRuntimeConfig(), runs: [subagentRuns.get("refresh-root")!] },
        async (scope) => {
          observing = true;
          ready.resolve(scope);
          await finishRun.promise;
          runFinishing.resolve();
          if (completion !== "complete") {
            const rejected = createDeferred<never>();
            rejected.reject();
            return await rejected.promise;
          }
          return "selected";
        },
        undefined,
        () => {
          publishedBeforeJoin ||= !finalReadSettled;
        },
      ),
    );
    const outcome = stopped.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    try {
      const scope = await withinTest(ready.promise, signal);
      const refresh = (caller: string) => {
        const pending = lane.run(caller, scope.refresh);
        accepted.push(pending);
        return pending;
      };
      let firstSettled = false;
      const first = refresh("first caller").then((count) => {
        firstSettled = true;
        return count;
      });
      void first.catch(() => {});
      await withinTest(entered[0]!.promise, signal);
      if (nativeFailure) {
        const results = Promise.allSettled([first, refresh("queued caller")]);
        gates[0]!.resolve();
        expect(await withinTest(results, signal)).toEqual([
          { status: "rejected", reason: failure },
          { status: "rejected", reason: failure },
        ]);
        expect(await Promise.allSettled([refresh("later caller")])).toEqual([
          { status: "rejected", reason: failure },
        ]);
        expect(contexts).toEqual(["kill-scope"]);
        finishRun.resolve();
        await expect(stopped).rejects.toBeInstanceOf(AggregateError);
        await expect(stopped).rejects.toMatchObject({ errors: [undefined, failure] });
        await expect(scope.refresh()).rejects.toThrow("refresh scope is no longer active");
        expect(contexts).toHaveLength(1);
        return;
      }
      await register("first");
      await register("second");
      const tail = Promise.all([refresh("second caller"), refresh("third caller")]);
      gates[0]!.resolve();
      await withinTest(entered[1]!.promise, signal);
      expect(firstSettled, "the first batch must not wait for its held successor").toBe(true);
      expect(await first).toBe(1);
      finishRun.resolve();
      await withinTest(runFinishing.promise, signal);
      gates[1]!.resolve();
      expect(await withinTest(tail, signal)).toEqual([3, 3]);
      expect(await outcome).toEqual(
        completion === "complete"
          ? { ok: true, value: "selected" }
          : { ok: false, error: undefined },
      );
      await expect(scope.refresh()).rejects.toThrow("refresh scope is no longer active");
      expect(contexts).toEqual(["kill-scope", "kill-scope"]);
      expect([publishedBeforeJoin, releasedBeforeJoin]).toEqual([false, false]);
      expect(consumedSnapshots).toBeGreaterThan(0);
    } finally {
      release();
      await Promise.allSettled([...accepted, stopped]);
      signal.removeEventListener("abort", release);
      lane.disable();
    }
  },
);

it("retains a captured child prefix when the next child's session preparation fails", async () => {
  const rootKey = "agent:main:subagent:prefix-root";
  const firstKey = "agent:main:subagent:prefix-first";
  const secondKey = "agent:main:subagent:prefix-second";
  const healthyKey = "agent:main:subagent:prefix-healthy";
  let storePath = "";
  for (const [runId, sessionKey, requesterSessionKey, queued] of [
    ["prefix-root", rootKey, owner, false],
    ["prefix-first", firstKey, rootKey, true],
    ["prefix-second", secondKey, rootKey, true],
    ["prefix-healthy", healthyKey, owner, false],
  ] as const) {
    storePath = await writeSession(runId, sessionKey);
    await registerRun(runId, sessionKey, requesterSessionKey, { queued });
  }
  const firstStart = vi.fn(async () => {});
  const secondStart = vi.fn(async () => {});
  const unrelatedStart = vi.fn(async () => {});
  for (const [runId, groupId, active, start] of [
    ["prefix-first", "prefix", "prefix-root", firstStart],
    ["prefix-second", "prefix", "prefix-root", secondStart],
    ["unrelated-prefix", "unrelated-prefix", "unrelated-active", unrelatedStart],
  ] as const) {
    enqueueControlRun(groupId, runId, [active], start);
  }
  const prepare = generations.prepareLeaseFacts;
  let capturedFirst = false;
  let failedReads = 0;
  const failure = "next child session preparation unavailable";
  vi.spyOn(generations, "prepareLeaseFacts").mockImplementation(async (input) => {
    if (capturedFirst && input.sessionKey === secondKey && failedReads === 0) {
      failedReads += 1;
      throw new Error(failure);
    }
    const generation = await prepare(input);
    if (input.sessionKey === firstKey) {
      capturedFirst = true;
    }
    return generation;
  });
  const result = await killAllControlledSubagentRuns({
    cfg: getRuntimeConfig(),
    controller,
    runs: [subagentRuns.get("prefix-root")!, subagentRuns.get("prefix-healthy")!],
    beforeKill: () => {
      releaseSwarmRun("unrelated-active");
      return true;
    },
  });
  expect(failedReads).toBe(1);
  expect(
    sessions.loadExactSessionEntryReadOnly({ storePath, sessionKey: rootKey })?.entry,
  ).toBeDefined();
  expect(result).toMatchObject({
    status: "error",
    failed: 1,
    error: expect.stringContaining(failure),
  });
  expect(
    firstStart,
    "an already captured reservation cannot escape on scope disposal",
  ).not.toHaveBeenCalled();
  expect(resolveSubagentSessionStatus(subagentRuns.get("prefix-first"))).toBe("killed");
  expect(resolveSubagentSessionStatus(subagentRuns.get("prefix-second"))).not.toBe("killed");
  expect(resolveSubagentSessionStatus(subagentRuns.get("prefix-healthy"))).toBe("killed");
  expect(unrelatedStart).toHaveBeenCalledOnce();
});

it.each([
  ...[undefined, 2, 4].map((faultAt) => ({ phase: "ancestor drain", faultAt })),
  { phase: "later sibling drain", faultAt: 1 },
])(
  "reports retained identity check $faultAt failure after $phase without losing descendant accounting",
  async ({ phase, faultAt }) => {
    const aKey = "agent:main:subagent:ancestor";
    const dKey = "agent:main:subagent:active-child";
    const gKey = "agent:main:subagent:late-grandchild";
    const healthyKey = "agent:main:subagent:healthy";
    let storePath = "";
    for (const [runId, sessionKey, requesterSessionKey] of [
      ["a", aKey, owner],
      ["d", dKey, aKey],
      ["healthy", healthyKey, owner],
      ["g", gKey, dKey],
    ] as const) {
      storePath = await writeSession(runId, sessionKey);
      if (runId !== "g") {
        await registerRun(runId, sessionKey, requesterSessionKey);
      }
    }
    const a = subagentRuns.get("a")!;
    const d = subagentRuns.get("d")!;
    const healthy = subagentRuns.get("healthy")!;
    const admit = (key: string, id: string, interrupt: () => void) =>
      beginControlAdmission(storePath, key, id, interrupt);
    const entered = createDeferred();
    const admissionA = await admit(aKey, "a-session", entered.resolve);
    const interruptD = vi.fn(() => admissionD.release());
    const admissionD = await admit(dKey, "d-session", interruptD);
    const healthyEntered = createDeferred();
    const admissionHealthy = await admit(healthyKey, "healthy-session", () => {
      healthyEntered.resolve();
      if (phase === "ancestor drain") {
        admissionHealthy.release();
      }
    });
    const abortA = vi.fn();
    const abortD = vi.fn(() => {
      expect(releaseSwarmRun("d")).toBe(true);
    });
    const handleA = createEmbeddedRunHandle({ runId: "a", abort: abortA });
    const handleD = createEmbeddedRunHandle({ runId: "d", abort: abortD });
    attachActiveEmbeddedRun("a-session", handleA, aKey);
    attachActiveEmbeddedRun("d-session", handleD, dKey);
    const startG = vi.fn(async () => {
      expect(await startQueuedSubagentRun("g")).toBe(true);
    });
    const startFailure = vi.fn(() => true);
    const prepare = generations.prepareLeaseFacts;
    let armed = false;
    let reads = 0;
    let failedReads = 0;
    const failure = "transient ancestor identity facts unavailable";
    const reader = vi.spyOn(generations, "prepareLeaseFacts").mockImplementation(async (input) => {
      const generation = await prepare(input);
      return {
        ...generation,
        assertCurrent() {
          generation.assertCurrent();
          if (armed && input.sessionKey === aKey) {
            reads += 1;
            if (reads === faultAt) {
              failedReads += 1;
              throw new Error(failure);
            }
          }
        },
      };
    });
    const grandchildCancelled = createDeferred();
    const stopObserving = subscribeSubagentRunChanges("projection", ({ runIds }) => {
      if (
        runIds?.includes("g") &&
        resolveSubagentSessionStatus(subagentRuns.get("g")) === "killed"
      ) {
        grandchildCancelled.resolve();
      }
    });
    const pending = killAllControlledSubagentRuns({
      cfg: getRuntimeConfig(),
      controller,
      runs: [a, healthy],
    });
    const awaitProgress = (signal: Promise<void>, label: string) =>
      Promise.race([
        signal,
        pending.then((result) => {
          throw new Error(`${label} was not reached: ${JSON.stringify(result)}`);
        }),
      ]);
    try {
      await awaitProgress(entered.promise, "ancestor interruption");
      expect(failedReads, "initial binding and iteration entered without a fault").toBe(0);
      expect(abortA).not.toHaveBeenCalled();
      expect(interruptD, "D remains admitted while A drains").not.toHaveBeenCalled();
      expect(d.execution.status).toBe("running");
      expect(subagentRuns.has("g")).toBe(false);
      await admissionD.run(async () => {
        await registerRun("g", gKey, dKey, { queued: true });
        enqueueControlRun("late-refresh", "g", ["d"], startG, {
          onStartFailure: startFailure,
        });
      });
      expect(startG).not.toHaveBeenCalled();
      armed = phase === "ancestor drain";
      admissionA.release();
      if (phase === "later sibling drain") {
        await awaitProgress(healthyEntered.promise, "healthy sibling interruption");
        await awaitProgress(grandchildCancelled.promise, "grandchild cancellation publication");
        await runSessionMutation({
          scope: storePath,
          identities: [gKey, "g-session"],
          run: async () => {},
        });
        expect(subagentRuns.get(a.runId)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
        expect(subagentRuns.get(d.runId)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
        expect(resolveSubagentSessionStatus(subagentRuns.get("g"))).toBe("killed");
        expect(startG).not.toHaveBeenCalled();
        armed = true;
        admissionHealthy.release();
      }
      const result = await pending;
      expect(
        subagentRuns.get(healthy.runId)?.endedReason,
        "independent healthy sibling still stops",
      ).toBe(SUBAGENT_ENDED_REASON_KILLED);
      expect(startFailure).not.toHaveBeenCalled();
      if (faultAt === undefined) {
        expect(result).toMatchObject({ status: "ok", killed: 4 });
        expect(resolveSubagentSessionStatus(subagentRuns.get("g"))).toBe("killed");
        expect(startG).not.toHaveBeenCalled();
      } else {
        expect(failedReads, "exactly one transient identity-facts fault").toBe(1);
        expect(
          sessions.loadExactSessionEntryReadOnly({ storePath, sessionKey: aKey })?.entry.sessionId,
        ).toBe("a-session");
        expect(result).toMatchObject({
          status: "error",
          failed: 1,
          error: expect.stringContaining(failure),
        });
      }
    } finally {
      armed = false;
      stopObserving();
      admissionA.release();
      admissionD.release();
      admissionHealthy.release();
      try {
        await pending;
      } finally {
        reader.mockRestore();
        releaseSwarmRun("d");
        releaseSwarmRun("g");
        await detachActiveEmbeddedRun("a-session", handleA, aKey);
        await detachActiveEmbeddedRun("d-session", handleD, dKey);
      }
      expectControlIdle();
    }
  },
);

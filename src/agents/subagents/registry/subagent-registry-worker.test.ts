import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MessageChannel } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../../test/helpers/sqlite-parent-observer.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  expectCollected,
  weak,
  weakControl,
} from "../../../gateway/session-collection.test-support.js";
import { GatewayScheduler } from "../../../infra/gateway-scheduler.js";
import { openNodeSqliteDatabase } from "../../../infra/node-sqlite.js";
import * as snapshotSource from "../../../infra/sqlite-snapshot-source.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import * as operationAdmission from "../../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import { LegacyPluginSdkResourceHost } from "../../../plugins/legacy-sdk-resource-host.js";
import { createOwnedTestInstance } from "../../../plugins/plugin-instance.test-support.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-context-binding.js";
import * as gatewayAdmission from "../../../process/gateway-work-admission.js";
import { onSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import * as sessionStateNotices from "../../../sessions/session-state-notices.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { clearOpenClawDatabaseQuarantine } from "../../../state/openclaw-quarantine-store.js";
import { seedOpenClawDatabaseQuarantine } from "../../../state/openclaw-quarantine-store.test-support.js";
import * as stateReads from "../../../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { collectForRetentionCheck } from "../../../test-utils/retention.js";
import {
  addSession,
  deleteSession,
  markExited,
  markProcessAwaitedByYield,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { isSubagentRegistryWriteCommand } from "../../subagent-test-fixtures.test-helpers.js";
import { mutateRequesterCompletionBatch } from "../completion/subagent-completion-admission.store.js";
import { resolveSubagentSessionAttachmentRootDir } from "../subagent-attachment-paths.js";
import {
  bindImmutableSubagentRun,
  getSubagentChildSessionCandidates,
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import {
  getSubagentRegistryPublicationRevision,
  subscribeSubagentRunChanges,
} from "./subagent-registry-publication.js";
import { createSubagentManagerTestOptions } from "./subagent-registry-queued-recovery.test-support.js";
import { createSubagentRunManager } from "./subagent-registry-run-manager.js";
import {
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryChangesToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import {
  clearSubagentRunsReadCacheForTest,
  getSubagentRunsSnapshotForRead,
  getSubagentSessionListRunsSnapshotForRead,
  prepareSubagentRegistrationRows,
} from "./subagent-registry-state.js";
import {
  change,
  entry,
  postimages,
  register,
  restore,
  stored,
  useSubagentRegistryWorkerFixture,
} from "./subagent-registry-worker.test-support.js";
import * as codec from "./subagent-registry.store.codec.js";
import type { SubagentRegistryWrite } from "./subagent-registry.store.types.js";
import { subagentRegistryOperations } from "./subagent-registry.store.worker.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { isSubagentRunPayloadEvicted } from "./subagent-run-payload-facts.js";

const fixture = useSubagentRegistryWorkerFixture();
const projections = [getSubagentRunsSnapshotForRead, getSubagentSessionListRunsSnapshotForRead];

function seed(...rows: SubagentRunRecord[]) {
  saveSubagentRegistryChangesToSqlite(
    new Map(rows.map((row) => [row.runId, row])),
    rows.map((row) => row.runId),
  );
}
function interceptChunks(
  onChunk: (value: unknown, forward: () => void) => void,
  signal?: AbortSignal,
) {
  const read = stateReads.executeExistingOpenClawStateRead;
  return vi
    .spyOn(stateReads, "executeExistingOpenClawStateRead")
    .mockImplementation((options, command, readOptions) =>
      read(options, command, {
        ...readOptions,
        ...(signal ? { signal } : {}),
        onChunkAsync: undefined,
        onChunk(value) {
          onChunk(value, () => readOptions?.onChunk?.(value));
        },
      }),
    );
}

it("restores shuffled durable rows in canonical order across bounded snapshot batches", async () => {
  const last = entry("paged-0", { createdAt: 3, task: "synthetic retained task ".repeat(24_000) });
  const first = entry("paged-1", { createdAt: 2, task: last.task });
  const second = entry("paged-2", { createdAt: 2, task: last.task });
  seed(second, last, first);
  const expected = [first, second, last].map((row) => stored(row.runId));
  const payloadBytes: number[] = [];
  const observe = interceptChunks((value, forward) => {
    payloadBytes.push(Buffer.byteLength(JSON.stringify(value)));
    forward();
    if (payloadBytes.length === 1) {
      seed({ ...second, model: "foreign metadata" }, entry("added-after-snapshot"));
    }
  });
  try {
    await restore();
    expect(observe).toHaveBeenCalledOnce();
    expect(payloadBytes.length).toBeGreaterThan(1);
    expect(Math.max(...payloadBytes)).toBeLessThanOrEqual(1024 * 1024);
    expect([...subagentRuns.values()]).toEqual(expected);
    expect([...getSubagentRunsForRequesterSession(first.requesterSessionKey)]).toEqual(expected);
    for (const row of [first, second, last]) {
      expect(getSubagentChildSessionCandidates(row.childSessionKey)).toEqual([
        subagentRuns.get(row.runId),
      ]);
    }
  } finally {
    observe.mockRestore();
  }
  await mutateSubagentRuns(["paged-0"], (rows) =>
    postimages([["paged-0", { ...rows.get("paged-0")!, label: "restored metadata" }]]),
  );
  await restore();
  await change("paged-2", { label: "after snapshot" });
  expect(stored("paged-2")).toMatchObject({
    model: "foreign metadata",
    label: "after snapshot",
  });
});

it("joins a cancelled stream without publishing partial restored rows", async () => {
  const entries = Array.from({ length: 129 }, (_, index) => entry(`cancelled-${index}`));
  seed(...entries);
  const revision = getSubagentRegistryPublicationRevision();
  const controller = new AbortController();
  const failure = new Error("Synthetic restore cancellation");
  const observe = interceptChunks((_value, forward) => {
    forward();
    controller.abort(failure);
  }, controller.signal);
  await expect(restore()).rejects.toThrow(failure.message);
  expect(subagentRuns.size).toBe(0);
  expect(getSubagentRegistryPublicationRevision()).toBe(revision);
  observe.mockRestore();
  await restore();
  expect(subagentRuns.size).toBe(entries.length);
});

it("refuses quarantined registry reads in the worker without replacing resident publication", async () => {
  const durable = entry("quarantined-durable");
  seed(durable);
  const pathname = openOpenClawStateDatabase().path;
  await closeOpenClawStateDatabaseAsync();
  const resident = entry("retained-resident");
  subagentRuns.set(resident.runId, resident);
  const revision = getSubagentRegistryPublicationRevision();
  const reason = "synthetic registry quarantine";
  seedOpenClawDatabaseQuarantine({ env: fixture.state.env, kind: "state", path: pathname, reason });
  const staging = vi.spyOn(snapshotSource, "startSqliteReadOnlyLocationAsync");
  const hostSql = observeParentSqlite();
  try {
    await expect(restore()).rejects.toThrow(reason);
    expect([...subagentRuns.keys()]).toEqual([resident.runId]);
    expect(subagentRuns.get(resident.runId)).toBe(resident);
    expect(getSubagentRegistryPublicationRevision()).toBe(revision);
    expect(staging).not.toHaveBeenCalled();
    expect(hostSql.counts).toEqual(emptySqliteCounts());
  } finally {
    hostSql.restore();
    staging.mockRestore();
    clearOpenClawDatabaseQuarantine(pathname, { env: fixture.state.env });
    await closeOpenClawStateDatabaseAsync();
  }
});

function interceptWrites(callback: (phase: "before" | "after") => void | Promise<void>) {
  return probe.command(stateWorker, async (command, executeOptions, scope) => {
    if (command.type === "subagents.persistChanges") {
      await callback("before");
    }
    const receipt = await scope.execute(command, executeOptions);
    if (command.type === "subagents.persistChanges") {
      await callback("after");
    }
    return receipt;
  });
}

function holdFirstAck(onWrite = () => {}, waitForRelease = true) {
  const reached = createDeferredCore();
  const release = createDeferredCore();
  let held = false;
  interceptWrites(async (phase) => {
    if (phase === "before") {
      onWrite();
    }
    if (phase === "after" && !held && waitForRelease) {
      held = true;
      reached.resolve();
      await release.promise;
    }
  });
  return { reached, release };
}

it.each(["delivered", "lost"] as const)(
  "publishes native registry receipts once without repeating their payload in the reply (%s)",
  async (delivery) => {
    const original = entry(`native-receipt-${delivery}`);
    await register(original);
    const replies: unknown[] = [];
    probe.command(stateWorker, async (command, executeOptions, scope) => {
      const reply = await scope.execute(command, executeOptions);
      if (command.type === "subagents.persistChanges") {
        replies.push(reply);
        if (delivery === "lost") {
          throw new SqliteWorkerError("Synthetic lost registry ACK", "outcome-unknown");
        }
      }
      return reply;
    });
    const notify = vi
      .spyOn(sessionStateNotices, "enqueueSessionStateNotice")
      .mockImplementation(() => {});
    const published = vi.fn();
    const stop = subscribeSubagentRunChanges("persistence", published);
    const onPublished = vi.fn();
    try {
      const value = await mutateSubagentRuns(
        [original.runId],
        (rows) => ({
          value: "updated",
          postimages: new Map([
            [original.runId, { ...rows.get(original.runId)!, label: "native receipt" }],
          ]),
          terminalEvents: [
            {
              input: {
                event: {
                  sessionKey: original.childSessionKey,
                  agentId: "main",
                  kind: "goal_changed",
                  actorType: "system",
                  summary: "Synthetic registry receipt notice",
                  watcherSessionKeys: [original.requesterSessionKey],
                },
                now: Date.now(),
              },
            },
          ],
        }),
        { onPublished },
      );
      expect(value).toBe("updated");
      expect(subagentRuns.get(original.runId)?.label).toBe("native receipt");
      expect(stored(original.runId)?.label).toBe("native receipt");
      expect(published).toHaveBeenCalledOnce();
      expect(onPublished).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        watcherSessionKey: original.requesterSessionKey,
        watcherStorePath: null,
        targetSessionKey: original.childSessionKey,
        lastSeenSequence: 0,
        queueOnly: false,
      });
      expect(replies).toEqual([undefined]);
    } finally {
      stop();
    }
  },
);

it.each(["after acknowledgment", "lost acknowledgment", "missing receipt"] as const)(
  "preserves the registry commit outcome and failure with %s",
  async (fault) => {
    const original = entry(`settlement-${fault}`);
    await register(original);
    const failure =
      fault === "lost acknowledgment"
        ? new SqliteWorkerError("Synthetic registry settlement failure", "outcome-unknown")
        : new Error("Synthetic registry settlement failure");
    const run = stateWorker.runOpenClawStateWorkerOperation;
    vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation").mockImplementationOnce(
      (context, operation, options) => {
        let admission: operationAdmission.SqliteWorkerOperationAdmission | undefined;
        const loseReceipt = () => {
          expect(admission?.committed).toBeDefined();
          Object.defineProperty(admission, "committed", { value: undefined });
        };
        return run(
          context,
          async (scope) => {
            const value = await operation({
              execute: async (command, executeOptions) => {
                const result = await scope.execute(command, executeOptions);
                if (
                  command.type === "subagents.persistChanges" &&
                  fault !== "after acknowledgment"
                ) {
                  loseReceipt();
                  if (fault === "lost acknowledgment") {
                    throw failure;
                  }
                }
                return result;
              },
            });
            if (fault === "after acknowledgment") {
              loseReceipt();
              throw failure;
            }
            return value;
          },
          {
            ...options,
            createAdmission: (nativeOperation) => {
              const prepared = options!.createAdmission!(nativeOperation);
              admission = prepared.admission;
              return prepared;
            },
          },
        );
      },
    );
    const outcome = await change(original.runId, { label: "durably updated" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(stored(original.runId)?.label).toBe("durably updated");
    expect(subagentRuns.get(original.runId)?.label).toBe(original.label);
    expect(outcome).toMatchObject({
      outcome: fault === "after acknowledgment" ? "committed" : "unknown",
      cause:
        fault === "missing receipt"
          ? expect.objectContaining({ message: "Registry committed receipt is unavailable" })
          : failure,
    });
  },
);

it("publishes overlapping durable and runtime-only mutations in FIFO order", async () => {
  await register({ ...entry("overlap"), cleanupHandled: false });
  const context = captureOpenClawStateWorkerContext();
  const registrationRows = await prepareSubagentRegistrationRows(
    "agent:main:subagent:overlap",
    [],
    context,
  );
  let writes = 0;
  const { reached, release } = holdFirstAck(() => {
    writes++;
  });
  const first = change("overlap", { label: "first mutation" });
  let second: Promise<void> | undefined;
  let third: Promise<void> | undefined;
  try {
    await awaitGateBeforeSettlement(
      reached.promise,
      first,
      "first commit did not reach its ACK gate",
    );
    expect(subagentRuns.get("overlap")?.label).toBeUndefined();
    const successorPlan = vi.fn((row: SubagentRunRecord) => {
      row.cleanupHandled = true;
    });
    second = change("overlap", successorPlan);
    third = change("overlap", (row) => {
      expect(row).toMatchObject({ label: "first mutation", cleanupHandled: true });
      expect(registrationRows().get("overlap")?.cleanupHandled).toBe(true);
      row.label = "last mutation";
    });
    expect(successorPlan).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([first, second, third]);
    expect(writes).toBe(2);
    for (const [row, cleanupHandled] of [
      [subagentRuns.get("overlap"), true],
      [stored("overlap"), false],
      [registrationRows().get("overlap"), true],
    ] as const) {
      expect(row).toMatchObject({ label: "last mutation", cleanupHandled });
    }
    expect(() => {
      subagentRuns.get("overlap")!.label = "uncommitted mutation";
    }).toThrow(TypeError);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second, third]);
  }
});

it("releases unrelated registration rows while following new owners and deletion receipts", async () => {
  vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
  const child = "agent:main:subagent:retained-registration";
  async function capture() {
    seed(
      entry("selected", { childSessionKey: child }),
      entry("unrelated", { execution: { status: "terminal", endedAt: 2 }, cleanupCompletedAt: 3 }),
    );
    const preparedRows = await prepareSubagentRegistrationRows(
      child,
      ["selected"],
      captureOpenClawStateWorkerContext(),
    );
    const retired = weak(getSubagentRunsSnapshotForRead(new Map()).get("unrelated")!);
    clearSubagentRunsReadCacheForTest();
    return { preparedRows, retired };
  }
  const { preparedRows, retired } = await capture();
  await expectCollected(weakControl(), retired);
  expect([...preparedRows().keys()]).toEqual(["selected"]);
  await register(entry("unrelated", { childSessionKey: child, generation: 2 }));
  expect(preparedRows().get("unrelated")?.generation).toBe(2);
  await mutateSubagentRuns(["selected"], () => postimages([["selected", null]]));
  expect(preparedRows().has("selected")).toBe(false);
  expect(preparedRows().has("unrelated")).toBe(true);
});

it("selects registration rows in owner order without traversing unrelated live runs", async () => {
  const child = "agent:main:subagent:indexed-registration";
  seed(
    entry("first", { childSessionKey: child }),
    entry("explicit", { createdAt: 2 }),
    entry("unrelated"),
  );
  await restore();
  const context = captureOpenClawStateWorkerContext();
  const prepare = () => prepareSubagentRegistrationRows(child, ["explicit"], context);
  const initial = await prepare();
  expect([...initial().keys()]).toEqual(["first", "explicit"]);
  const traversal = vi.spyOn(subagentRuns, Symbol.iterator);
  const reader = await prepare();
  expect([...reader().keys()]).toEqual(["first", "explicit"]);
  expect(traversal).not.toHaveBeenCalled();
  traversal.mockRestore();
  subagentRuns.set("first", entry("first", { childSessionKey: "agent:main:elsewhere" }));
  subagentRuns.set("last", entry("last", { childSessionKey: child }));
  expect([...reader().keys()]).toEqual(["explicit", "last"]);
  await register(entry("durable-next", { childSessionKey: child }));
  expect([...reader().keys()]).toEqual(["explicit", "durable-next", "last"]);
  await mutateSubagentRuns(["explicit"], () => postimages([["explicit", null]]));
  expect([...reader().keys()]).toEqual(["durable-next", "last"]);
});

it("persists prepared-only registration without resurrecting it after a queued deletion", async () => {
  await register(entry("warm-registration"));
  const original = entry("prepared-deletion");
  await mutateSubagentRuns([original.runId], (rows) => ({ value: undefined, postimages: rows }), {
    preparedRows: () => new Map([[original.runId, original]]),
  });
  expect(subagentRuns.has(original.runId)).toBe(true);
  expect(loadSubagentRegistryFromSqlite().has(original.runId)).toBe(true);
  const preparedRows = await prepareSubagentRegistrationRows(
    original.childSessionKey,
    [original.runId],
    captureOpenClawStateWorkerContext(),
  );
  const { reached, release } = holdFirstAck();
  const deletion = mutateSubagentRuns([original.runId], () => postimages([[original.runId, null]]));
  let successor: Promise<boolean> | undefined;
  try {
    await awaitGateBeforeSettlement(reached.promise, deletion, "delete did not reach its ACK gate");
    successor = mutateSubagentRuns(
      [original.runId],
      (rows) => {
        const previous = rows.get(original.runId);
        return {
          value: Boolean(previous),
          ...(previous ? { postimages: new Map([[original.runId, previous]]) } : {}),
        };
      },
      { preparedRows },
    );
    release.resolve();
    await deletion;
    await expect(successor).resolves.toBe(false);
    expect(subagentRuns.has(original.runId)).toBe(false);
    expect(loadSubagentRegistryFromSqlite().has(original.runId)).toBe(false);
  } finally {
    release.resolve();
    await Promise.allSettled([deletion, successor]);
  }
});

it("fences an uncertain row through source close until canonical restoration", async () => {
  await register(entry("uncertain"));
  const failure = new SqliteWorkerError("synthetic lost transport outcome", "outcome-unknown");
  const execute = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
  execute.mockRejectedValueOnce(failure);
  await expect(change("uncertain", { label: "not acknowledged" })).rejects.toMatchObject({
    outcome: "unknown",
  });
  const blocked = vi.fn((row: SubagentRunRecord) => {
    row.label = "must not plan";
  });
  await expect(change("uncertain", blocked)).rejects.toMatchObject({ outcome: "unknown" });
  expect(blocked).not.toHaveBeenCalled();
  execute.mockRestore();
  await closeOpenClawStateDatabaseAsync();
  openOpenClawStateDatabase();
  await expect(change("uncertain", blocked)).rejects.toMatchObject({ outcome: "unknown" });
  expect(blocked).not.toHaveBeenCalled();
  await restore();
  await change("uncertain", { label: "after canonical restore" });
  expect(stored("uncertain")?.label).toBe("after canonical restore");
});

it("serializes opposite multi-row orders without a lock-order deadlock", async () => {
  await register(entry("a"), entry("b"));
  const update = (ids: string[], label: string) =>
    mutateSubagentRuns(ids, (rows) =>
      postimages(
        [...rows].map(([id, row]) => [id, { ...row, label: `${row.label ?? ""}${label}` }]),
      ),
    );
  await Promise.all([update(["a", "b"], "first"), update(["b", "a"], "/second")]);
  expect([...loadSubagentRegistryFromSqlite().values()].map((row) => row.label)).toEqual([
    "first/second",
    "first/second",
  ]);
});

it("finishes committed Stop cleanup before reporting a failed durable wake write", async () => {
  const child = entry("wake-write-failure", {
    childAgentId: "main",
    execution: { status: "running", startedAt: 1, suppressSessionEffects: true },
  });
  await register(child);
  const service = createProcessSessionFixture({ id: "wake-write-failure", backgrounded: true });
  service.agentId = child.childAgentId;
  service.sessionKey = child.childSessionKey;
  service.independentService = true;
  const failure = new Error("wake write failed");
  service.durable = {
    observe: async () => {},
    cancel: vi.fn(),
    remove: vi.fn(),
    finalize: async () => {},
    drain: async () => {},
    setWakeRetired: async (retired) => {
      if (retired) {
        throw failure;
      }
    },
  };
  addSession(service);
  try {
    await markProcessAwaitedByYield(service, child.runId);
    const options = createSubagentManagerTestOptions(subagentRuns, async () => {
      throw new Error("unexpected Gateway call");
    });
    const cleanup = vi.spyOn(options, "completeCleanupBookkeeping");
    const manager = createSubagentRunManager(options);
    await expect(manager.markSubagentRunTerminated({ runId: child.runId })).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(stored(child.runId)?.suppressAnnounceReason).toBe("killed");
    expect(service.durable.cancel).not.toHaveBeenCalled();
  } finally {
    markExited(service, 0, null, "completed");
    deleteSession(service.id);
  }
});

it("settles a plugin-origin requester cohort and killed-child cleanup during shutdown drain", async () => {
  const host = new LegacyPluginSdkResourceHost();
  const scheduler = new GatewayScheduler();
  host.bindScheduler(scheduler);
  const instance = createOwnedTestInstance("shutdown-settle");
  const children = Array.from({ length: 18 }, (_, index) =>
    entry(`child-${index}`, {
      completion: { required: true },
      delivery: { status: "pending" as const },
      requesterSettleWake: { status: "pending" as const, attemptCount: 0, rearmGeneration: 1 },
    }),
  );
  const stopped = entry("killed", {
    attachmentId: "cc30d548-d417-46f1-a15f-f057e136f3ba",
    childSessionIdentity: { sessionId: "killed-session" },
    collect: true,
    execution: { status: "running", startedAt: 1, suppressSessionEffects: true },
  });
  await register(...children, stopped);
  const attachmentDir = path.join(
    resolveSubagentSessionAttachmentRootDir({
      agentId: "main",
      childSessionKey: stopped.childSessionKey,
    }),
    stopped.attachmentId!,
  );
  await fs.mkdir(attachmentDir, { recursive: true });
  const manager = createSubagentRunManager({
    ...createSubagentManagerTestOptions(subagentRuns, async () => {
      throw new Error("Stress fixture unexpectedly called the Gateway");
    }),
    reportSubagentWaitExpiry: async () => {
      throw new Error("Stress fixture unexpectedly reported a wait expiry");
    },
  });
  const context = captureOpenClawStateWorkerContext();
  const completions = children.map((child) =>
    change(child.runId, (row) => {
      row.execution = { status: "terminal", startedAt: 1, endedAt: 2, outcome: { status: "ok" } };
      row.completion = { required: true, capturedAt: 2, resultText: `result ${child.runId}` };
    }),
  );
  const wakes = children.map((child) =>
    mutateRequesterCompletionBatch({
      entries: [child],
      context,
      assertCurrent: () => {},
      operation: {
        kind: "transition",
        state: { status: "dispatching", attemptCount: 1, rearmGeneration: 1 },
      },
    }),
  );
  const settlement = host.run(() =>
    instance.run(() =>
      Promise.all(wakes).then(() =>
        mutateRequesterCompletionBatch({
          entries: [...subagentRuns.values()].filter(({ runId }) => runId !== stopped.runId),
          context,
          operation: { kind: "settle", outcome: { delivered: true, path: "direct" } },
          assertCurrent: () => {},
        }),
      ),
    ),
  );
  gatewayAdmission.markGatewayRestartDraining("stop (SIGTERM)");
  scheduler.beginClose();
  const killed = manager.markSubagentRunTerminated({
    runId: stopped.runId,
    reason: "synthetic kill",
    suppressTaskDelivery: true,
  });
  const results = await Promise.allSettled([...completions, settlement, killed]);
  gatewayAdmission.resetGatewayWorkAdmission();
  await host.close();
  await scheduler.stop();
  expect(results.filter((result) => result.status === "rejected")).toEqual([]);
  await expect(fs.stat(attachmentDir)).rejects.toMatchObject({ code: "ENOENT" });
  const saved = loadSubagentRegistryFromSqlite();
  expect(saved.size).toBe(children.length + 1);
  for (const child of children) {
    expect(saved.get(child.runId)).toMatchObject({
      execution: { status: "terminal" },
      completion: { resultText: `result ${child.runId}` },
    });
  }
  expect(saved.get(stopped.runId)).toMatchObject({
    execution: { status: "terminal", outcome: { status: "error", error: "synthetic kill" } },
    killReconciliation: { suppressTaskDelivery: true },
    suppressAnnounceReason: "killed",
  });
  expect([...saved.values()].every((row) => row.requesterSettleWake === undefined)).toBe(true);
});

it("installs captured raw postimages and runtime custody before notifying every projection", async () => {
  vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
  await register(entry("changed"), entry("removed"));
  await restore();
  const { reached, release } = holdFirstAck();
  const events: string[] = [];
  const stop = subscribeSubagentRunChanges("persistence", () => {
    events.push("observer");
    for (const read of projections) {
      expect(read(new Map()).get("changed")?.execution.status).toBe("terminal");
      expect(read(new Map()).has("removed")).toBe(false);
    }
  });
  const required = ["captured"];
  const draft = entry("changed", {
    label: "captured",
    cleanupHandled: true,
    execution: { status: "terminal" as const, endedAt: 2 },
    outputSchema: Object.freeze({ required }),
  });
  const pending = mutateSubagentRuns(
    ["changed", "removed"],
    () =>
      postimages([
        ["changed", draft],
        ["removed", null],
      ]),
    {
      onPublished: () => {
        events.push("custody");
      },
    },
  );
  try {
    await awaitGateBeforeSettlement(reached.promise, pending, "publication missed ACK gate");
    draft.label = "uncommitted caller edit";
    draft.execution.endedAt = 3;
    required.push("uncommitted");
    expect(events).toEqual([]);
    expect(subagentRuns.has("removed")).toBe(true);
    release.resolve();
    await pending;
    expect(events).toEqual(["custody", "observer"]);
    expect(subagentRuns.get("changed")).toMatchObject({
      label: "captured",
      cleanupHandled: true,
      execution: { endedAt: 2 },
      outputSchema: { required: ["captured"] },
    });
    expect(stored("changed")?.cleanupHandled).toBe(false);
  } finally {
    release.resolve();
    stop();
    await Promise.allSettled([pending]);
  }
});

it("leaves the native writer free while initial registry admission waits", async () => {
  await register(entry("admission-lock"));
  using writer = probe.writerLock(openOpenClawStateDatabase().path);
  const admission = probe.admission(operationAdmission, (request, grant, admit) => {
    writer.observe(request.stage);
    admit(request, grant);
  });
  try {
    await change("admission-lock", { label: "admitted mutation" });
    expect(writer.observed).toEqual(["transaction:free", "commit:held"]);
    expect(stored("admission-lock")?.label).toBe("admitted mutation");
  } finally {
    admission.mockRestore();
  }
});

it.each(["accepted", "revoked"] as const)(
  "takes the first grant once before a busy registry BEGIN when the commit is %s",
  (result) => {
    seed(entry("pending"));
    const database = openOpenClawStateDatabase();
    const busy = Object.assign(new Error("writer busy"), { errcode: 5 });
    const timeouts: (number | undefined)[] = [];
    const stages: string[] = [];
    vi.spyOn(operationAdmission, "requestSqliteWorkerOperationAdmission").mockImplementation(
      ({ stage }) => {
        stages.push(stage);
        if (stage === "commit" && result === "revoked") {
          throw busy;
        }
      },
    );
    const { port1, port2 } = new MessageChannel();
    const persist = () =>
      subagentRegistryOperations["subagents.persistChanges"](
        { writeId: "attempt", values: [], deleteRunIds: ["pending"] },
        {
          open: () => database,
          stateOptions: () => ({ env: fixture.state.env, path: database.path }),
          writeAdmitted: () => {
            throw new Error("Registry writes use their own admission");
          },
          write: (operation, options) => {
            expect(stages).toEqual(["transaction"]);
            timeouts.push(options?.busyTimeoutMs);
            const attempt = () =>
              operationAdmission.withSqliteWorkerOperationAdmission({ port: port1 }, () =>
                runOpenClawStateWriteTransaction(
                  operation,
                  { database },
                  {
                    ...options,
                    busyTimeoutMs: options?.busyTimeoutMs ?? 0,
                  },
                ),
              );
            if (timeouts.length > 1) {
              return attempt();
            }
            using blocker = openNodeSqliteDatabase(database.path);
            blocker.exec("BEGIN IMMEDIATE");
            try {
              return attempt();
            } finally {
              blocker.exec("ROLLBACK");
            }
          },
        },
      );
    try {
      if (result === "revoked") {
        expect(persist).toThrow(busy);
        expect(stored("pending")).toBeDefined();
      } else {
        persist();
        expect(stored("pending")).toBeUndefined();
      }
      expect(timeouts).toEqual([undefined, 250]);
      expect(stages).toEqual(["transaction", "commit"]);
    } finally {
      port1.close();
      port2.close();
    }
  },
);

it.each(["transaction", "commit"] as const)(
  "revalidates live caller authority at native %s admission",
  async (stage) => {
    await register(entry("guarded"));
    let current = true;
    probe.admission(operationAdmission, (request, grant, admit) => {
      if (request.stage === stage) {
        current = false;
      }
      admit(request, grant);
    });
    const mutation = change(
      "guarded",
      { label: "must roll back" },
      {
        assertCurrent: () => {
          if (!current) {
            throw new Error("Caller retired");
          }
        },
      },
    );
    await expect(mutation).rejects.toMatchObject({ outcome: "not-committed" });
    expect(subagentRuns.get("guarded")?.label).toBeUndefined();
    expect(stored("guarded")?.label).toBeUndefined();
  },
);

it("keeps an acknowledged row and notifies readers when its custody callback fails", async () => {
  vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
  await register({ ...entry("callback"), execution: { status: "queued" } });
  await restore();
  const readStates = () =>
    projections.map((read) => read(new Map()).get("callback")?.execution.status);
  expect(readStates()).toEqual(["queued", "queued"]);
  const revision = getSubagentRegistryPublicationRevision();
  const observed = vi.fn(readStates);
  const stop = subscribeSubagentRunChanges("persistence", observed);
  try {
    await expect(
      change(
        "callback",
        { label: "committed", execution: { status: "running" } },
        {
          onPublished: () => {
            throw new Error("Synthetic custody failure");
          },
        },
      ),
    ).rejects.toMatchObject({ outcome: "committed", publication: "published" });
    expect(observed).toHaveBeenCalledOnce();
    expect(observed).toHaveReturnedWith(["running", "running"]);
    expect(getSubagentRegistryPublicationRevision()).toBe(revision + 1);
    expect(subagentRuns.get("callback")?.label).toBe("committed");
    expect(stored("callback")?.label).toBe("committed");
    await change("callback", { cleanupCompletedAt: 3 });
  } finally {
    stop();
  }
});

it.each(["projection", "persistence"] as const)(
  "dispatches a committed collector event when a %s observer fails",
  async (phase) => {
    await register(
      entry("collector-observer", {
        collect: true,
        swarmRequesterSessionKey: "global",
        requesterAgentId: "ops",
        groupId: "collector-group",
        execution: { status: "queued" },
      }),
    );
    const observed = vi.fn();
    const stopEvents = onSessionLifecycleEvent(observed);
    let failed = false;
    const stopObserver = subscribeSubagentRunChanges(phase, () => {
      if (!failed) {
        failed = true;
        throw new Error("collector observer failed");
      }
    });
    try {
      await change("collector-observer", {
        execution: { status: "running", startedAt: 2 },
      });
      expect(stored("collector-observer")?.execution.status).toBe("running");
      expect(observed).toHaveBeenCalledExactlyOnceWith({
        sessionKey: "global",
        agentId: "ops",
        reason: "swarm",
        scope: "runtime",
      });
      await restore();
      await change("collector-observer", { label: "same lifecycle" });
      expect(observed).toHaveBeenCalledOnce();
    } finally {
      stopObserver();
      stopEvents();
    }
  },
);

it.each(["before ACK", "inside failing callback"] as const)(
  "keeps an old-source commit from notifying a replacement database (%s)",
  async (transition) => {
    await register(entry("source"));
    const { reached, release } = holdFirstAck(undefined, transition === "before ACK");
    const observed = vi.fn();
    const stop = subscribeSubagentRunChanges("persistence", observed);
    const revision = getSubagentRegistryPublicationRevision();
    const replaceSource = () => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(fixture.state.stateDir, "replacement"));
    };
    const pending = change(
      "source",
      { label: "old database commit" },
      {
        onPublished: () => {
          if (transition === "inside failing callback") {
            replaceSource();
            throw new Error("Synthetic custody failure after source replacement");
          }
        },
      },
    );
    const outcome = pending.catch((error: unknown) => error);
    try {
      if (transition === "before ACK") {
        await awaitGateBeforeSettlement(reached.promise, pending, "write missed its ACK gate");
        replaceSource();
        release.resolve();
      }
      expect(await outcome).toMatchObject({
        outcome: "committed",
        publication: transition === "before ACK" ? "superseded" : "published",
      });
      vi.unstubAllEnvs();
      expect(subagentRuns.get("source")?.label).toBe(
        transition === "before ACK" ? undefined : "old database commit",
      );
      expect(stored("source")?.label).toBe("old database commit");
      expect(observed).not.toHaveBeenCalled();
      expect(getSubagentRegistryPublicationRevision()).toBe(revision);
    } finally {
      release.resolve();
      await outcome;
      stop();
    }
  },
);

it("retains the execution's Gateway binding through immutable metadata publications", async () => {
  const child = entry("bound");
  child.execution = { status: "terminal", endedAt: 2 };
  child.requesterSettleWake = { status: "pending", attemptCount: 0 };
  const gateway = createGatewayContext();
  let gatewayOpen = true;
  const resolver = () => (gatewayOpen ? gateway : undefined);
  const alias = await mutateSubagentRuns(
    [child.runId],
    () => ({ ...postimages([[child.runId, child]]), value: child }),
    {
      onPublished: (rows) => {
        const published = rows.get(child.runId);
        if (!published) {
          throw new Error("Bound registration did not publish its row");
        }
        bindGatewayContextResolver(published, resolver);
      },
    },
  );
  const initial = subagentRuns.get(child.runId)!;
  expect(Object.isFrozen(initial)).toBe(true);
  expect(getGatewayContextResolver(initial)).toBe(resolver);
  expect(isSameSubagentRunOwner(initial, alias)).toBe(true);

  const previousBinding = bindImmutableSubagentRun(initial);
  using bind = vi.spyOn(codec, "bindSubagentRunRecord");
  await change(child.runId, { label: "updated metadata" });
  expect(bindImmutableSubagentRun(initial)).toBe(previousBinding);
  expect(bind).toHaveBeenCalledTimes(1);

  const published = subagentRuns.get(child.runId)!;
  expect(published).not.toBe(initial);
  expect(Object.isFrozen(published)).toBe(true);
  expect(getGatewayContextResolver(published)).toBe(resolver);
  expect(stored(child.runId)?.label).toBe("updated metadata");
  expect(isSameSubagentRunOwner(published, alias)).toBe(true);

  gatewayOpen = false;
  expect(getGatewayContextResolver(initial)?.()).toBeUndefined();
  expect(getGatewayContextResolver(published)?.()).toBeUndefined();
});

it("releases serialized payloads while their immutable registry rows remain resident", async () => {
  await register(entry("binding-retention", { task: "synthetic retained task ".repeat(1024) }));
  const resident = subagentRuns.get("binding-retention")!;
  const expected = codec.bindSubagentRunRecord(resident);
  const binding = weak(bindImmutableSubagentRun(resident));
  await collectForRetentionCheck("registry-serialized-binding");
  expect(binding.deref()).toBeUndefined();
  expect(subagentRuns.get(resident.runId)).toBe(resident);
  expect(bindImmutableSubagentRun(resident)).toEqual(expected);
  using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
  await change(resident.runId, {});
  expect(worker).not.toHaveBeenCalled();
});

it("matches the previous commit algorithm's writes and exact bytes through randomized row lifetimes", async () => {
  type Write = Pick<SubagentRegistryWrite, "values" | "deleteRunIds">;
  const actual: Write[] = [];
  probe.command(stateWorker, (request, options, scope) => {
    if (isSubagentRegistryWriteCommand(request)) {
      actual.push({ values: request.input.values, deleteRunIds: request.input.deleteRunIds });
    }
    return scope.execute(request, options);
  });
  let random = 2673;
  const nextRandom = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0);
  const covered = new Set<number>();
  let evicted = 0;
  let skipped = 0;
  for (let step = 0; step < 160; step++) {
    const slot = (nextRandom() >>> 16) % 8;
    const id = `binding-${slot}`;
    const operation = (nextRandom() >>> 16) % 8;
    covered.add(operation);
    const previous = subagentRuns.get(id);
    if (previous && isSubagentRunPayloadEvicted(previous)) {
      evicted++;
    }
    let draft: SubagentRunRecord | null = null;
    let expected: Write | undefined;
    actual.length = 0;
    await mutateSubagentRuns([id], (rows) => {
      const current = rows.get(id);
      draft = current
        ? { ...current }
        : entry(id, {
            task: `Synthetic task ${slot}`,
            completionTarget: slot % 2 ? "parent" : undefined,
            cleanupHandled: false,
          });
      switch (operation) {
        case 0:
          break;
        case 1:
          draft.label = `label-${step}`;
          break;
        case 2:
          draft.completion = {
            ...draft.completion!,
            resultText: `result-${step}`,
            terminalReply: { disposition: "visible", text: `nested-${step}` },
          };
          break;
        case 3:
          draft.cleanupHandled = !draft.cleanupHandled;
          break;
        case 4:
          draft.execution = { status: "terminal", endedAt: 2 };
          draft.cleanupCompletedAt = 2;
          draft.delivery = { status: "delivered" };
          break;
        case 5:
          draft.completion = structuredClone(draft.completion);
          break;
        case 6:
          draft.completion = {
            terminalReply: draft.completion?.terminalReply,
            resultText: draft.completion?.resultText,
            required: draft.completion!.required,
          };
          break;
        case 7:
          draft = null;
          break;
      }
      const value = draft && codec.bindSubagentRunRecord(draft);
      const values =
        value &&
        !(
          previous &&
          !isSubagentRunPayloadEvicted(previous) &&
          isDeepStrictEqual(value, codec.bindSubagentRunRecord(previous))
        )
          ? [value]
          : [];
      const deleteRunIds = draft ? [] : [id];
      expected = values.length || deleteRunIds.length ? { values, deleteRunIds } : undefined;
      return postimages([[id, draft]]);
    });
    expect(actual, `step ${step}, operation ${operation}`).toEqual(expected ? [expected] : []);
    if (!expected) {
      skipped++;
    }
    const published = subagentRuns.get(id);
    if (published && draft) {
      expect(isSameSubagentRunOwner(published, draft)).toBe(true);
      expect(Object.isFrozen(published)).toBe(true);
    }
    if (step === 53 || step === 107) {
      await restore();
    }
  }
  expect(covered.size).toBe(8);
  expect(evicted).toBeGreaterThan(0);
  expect(skipped).toBeGreaterThan(0);
});

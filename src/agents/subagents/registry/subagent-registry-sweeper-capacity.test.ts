import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/config.js";
import { createOwnedWorkerTaskPool } from "../../../infra/worker-task-pool.js";
import * as stateReads from "../../../state/openclaw-state-db-readonly.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { compactSubagentRunForMemory } from "./subagent-registry-memory.js";
import { saveSubagentRegistryToSqlite } from "./subagent-registry-state.fixture.test-support.js";
import {
  createArchivedSubagentSweeperRun,
  createSubagentSweeperHarness,
} from "./subagent-registry-sweeper.test-support.js";

vi.mock("../../../state/openclaw-state-read-pool.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../state/openclaw-state-read-pool.js")>();
  return {
    ...actual,
    createStateReadPool: (...args: Parameters<typeof actual.createStateReadPool>) =>
      createOwnedWorkerTaskPool(
        {
          workerUrl: args[0],
          maxWorkers: 1,
          workerOptions: { resourceLimits: { maxOldGenerationSizeMb: 64 } },
        },
        { retainedTransport: true, nativeSource: args[1], databaseAccess: "read-only" },
      ),
  };
});

it("archives consecutive groups of 108 large retained tasks without killing its reader", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const rows = new Map(
      Array.from({ length: 108 }, (_, index) => {
        const runId = `archive-${index}`;
        return [
          runId,
          createArchivedSubagentSweeperRun({
            runId,
            childSessionKey: `agent:main:subagent:${runId}`,
            task: "x".repeat(384 * 1024),
            cleanupCompletedAt: Date.now() - 600_000,
            completion: { required: false },
            delivery: { status: "delivered" },
            collect: true,
            groupId: "archive-group",
            collectorCompletion: { status: "done" },
          }),
        ] as const;
      }),
    );
    const runs = new Map([...rows].map(([id, row]) => [id, compactSubagentRunForMemory(row)]));
    const harness = createSubagentSweeperHarness(runs.get("archive-0")!, runs);
    vi.mocked(stateWorker.runOpenClawStateWorkerOperation).mockRestore();
    harness.callGateway.mockResolvedValue({});
    for (let pass = 0; pass < 2; pass++) {
      saveSubagentRegistryToSqlite(rows);
      for (const [id, row] of rows) {
        runs.set(id, compactSubagentRunForMemory(row));
      }
      await harness.sweeper.runTick();
      expect(harness.warn.mock.calls).toEqual([]);
      expect(runs.size).toBe(0);
      const durable = await stateReads.executeExistingOpenClawStateRead(
        { env: state.env },
        {
          type: "subagents.runs",
          scope: { kind: "ids", runIds: [...rows.keys()] },
        },
      );
      expect(durable && "runs" in durable && durable.runs.size).toBe(0);
      expect(harness.sweepPendingLifecycle).toHaveBeenCalledTimes(pass + 1);
    }
  });
});

it("keeps accepted-spawn custody armed when the lazy termination module fails to load", async () => {
  vi.resetModules();
  // mock-isolation: the control needs the module's load itself to fail, so no real export may be spread in.
  vi.doMock("../spawn/subagent-spawn-cleanup.js", () => {
    throw new Error("spawn cleanup module failed to load");
  });
  try {
    const { reconcileAcceptedSpawnRollback } =
      await import("./subagent-registry-sweep-accepted.js");
    const rollback = { gatewayRunId: "gw-run", requestedAt: 1, reason: "accepted spawn failed" };
    const entry = {
      runId: "run-accepted",
      childSessionKey: "agent:main:subagent:child",
      collect: true,
      acceptedSpawnRollback: rollback,
    } as unknown as Parameters<typeof reconcileAcceptedSpawnRollback>[0]["entry"];
    const runs = new Map([["run-accepted", entry]]);
    const recordAcceptedSubagentSpawnRollback = vi.fn(async () => ({
      status: "persisted" as const,
    }));
    const releaseAcceptedSubagentSpawnRollback = vi.fn(async () => true);
    const rollbackSubagentRunRegistration = vi.fn(async () => true);
    const settleFailedQueuedSubagentLaunch = vi.fn(async () => true);
    const sweep = () =>
      reconcileAcceptedSpawnRollback({
        runId: "run-accepted",
        entry,
        runs,
        callGateway: vi.fn() as never,
        recordAcceptedSubagentSpawnRollback,
        releaseAcceptedSubagentSpawnRollback,
        rollbackSubagentRunRegistration,
        settleFailedQueuedSubagentLaunch,
        warn: vi.fn(),
      });

    // A failed load is an unconfirmed stop: the sweep neither throws nor settles.
    await expect(sweep()).resolves.toBe(true);
    expect(recordAcceptedSubagentSpawnRollback).toHaveBeenCalledTimes(1);
    expect(settleFailedQueuedSubagentLaunch).not.toHaveBeenCalled();
    expect(releaseAcceptedSubagentSpawnRollback).not.toHaveBeenCalled();
    expect(rollbackSubagentRunRegistration).not.toHaveBeenCalled();
    expect(runs.get("run-accepted")?.acceptedSpawnRollback).toBe(rollback);

    // The custody stays armed, so the next sweep pass retries the same stop.
    await expect(sweep()).resolves.toBe(true);
    expect(recordAcceptedSubagentSpawnRollback).toHaveBeenCalledTimes(2);
    expect(releaseAcceptedSubagentSpawnRollback).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock("../spawn/subagent-spawn-cleanup.js");
    vi.resetModules();
  }
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import {
  createOpenClawTestState as createState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { initializeGatewayResourceProfile } from "./gateway-resource-profile.js";
import { getTrackedWorkerPoolSnapshot } from "./worker-cpu.js";
import { initializeWorkerMemoryBudget } from "./worker-memory-budget.js";

let state: OpenClawTestState;

beforeEach(async () => {
  initializeWorkerMemoryBudget(initializeGatewayResourceProfile({ profile: "lean" }), undefined);
  state = await createState({ scenario: "minimal" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await sessionStoreLane.pool.rotate().catch(() => {});
  await state.cleanup();
  initializeWorkerMemoryBudget(
    initializeGatewayResourceProfile({ profile: "standard" }),
    undefined,
  );
});

it("keeps co-hosted session store readers warm under concurrency without false evictions or rotations", async () => {
  const sessionKey = "agent:main:shared-host-concurrent";
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });

  // Warm the hosted sqlite-store agent writer in the lean shared worker host.
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: databasePath, env: state.env },
    { sessionId: "seed-1", updatedAt: 100 },
  );

  // Warm sessionStoreLane once before measuring steady-state concurrent reads.
  const warmed = await readSessionEntryReadOnlyInWorker({
    agentId: "main",
    sessionKey,
    storePath: databasePath,
    env: state.env,
  });
  expect(warmed?.sessionId).toBe("seed-1");

  // Confirm sqlite-store and sessionStoreLane are actually co-hosted in the shared host
  // (and neither fell back to a dedicated worker isolate).
  const censusBefore = getTrackedWorkerPoolSnapshot().workerCensus;
  const sharedHostBefore = censusBefore.find((row) => row.kind === "shared-worker-host.worker.js");
  const dedicatedTargetWorkers = censusBefore.filter(
    (row) => row.kind === "session-transcript.worker.js" || row.kind === "sqlite-store.worker.js",
  );
  if (
    !sharedHostBefore ||
    (sharedHostBefore.hostedEndpoints ?? 0) < 2 ||
    dedicatedTargetWorkers.length > 0
  ) {
    throw new Error("Expected a hosted endpoint in the qualified lean runtime");
  }
  expect(sharedHostBefore).toMatchObject({ count: 1 });
  const hostedEndpointsBefore = sharedHostBefore.hostedEndpoints ?? 0;

  const rotateSpy = vi.spyOn(sessionStoreLane.pool, "rotate");
  const workersCreatedBefore = sessionStoreLane.pool.getSnapshot().workersCreated;
  expect(workersCreatedBefore).toBeGreaterThanOrEqual(1);
  const closedDatabases: unknown[] = [];
  const origRun = sessionStoreLane.pool.run.bind(sessionStoreLane.pool);
  vi.spyOn(sessionStoreLane.pool, "run").mockImplementation(async (input, controls) => {
    const reply = await origRun(input, controls);
    if (reply.ok && "closedHistoryDatabase" in reply && reply.closedHistoryDatabase) {
      closedDatabases.push(reply.closedHistoryDatabase);
    }
    return reply;
  });

  // Run overlapping database-addressed reads on sessionStoreLane while sqlite-store holds the writer open.
  const concurrentResults = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      withSessionHistoryWorkerDatabase(
        { agentId: "main", path: databasePath, env: state.env },
        (owner) =>
          owner.readEntryResult({
            scope: {
              agentId: "main",
              databaseAgentId: "main",
              storePath: databasePath,
              env: state.env,
              sessionKey: index % 2 === 0 ? sessionKey : `agent:main:missing-${index}`,
            },
          }),
        sessionStoreLane,
      ),
    ),
  );

  expect(concurrentResults).toHaveLength(8);
  for (const [index, result] of concurrentResults.entries()) {
    expect(result.ok).toBe(true);
    if (result.ok) {
      if (index % 2 === 0) {
        expect(result.value?.sessionId).toBe("seed-1");
      } else {
        expect(result.value).toBeUndefined();
      }
    }
  }
  expect(closedDatabases).toEqual([]);
  expect(rotateSpy).not.toHaveBeenCalled();
  expect(sessionStoreLane.pool.getSnapshot().workersCreated).toBeLessThanOrEqual(
    workersCreatedBefore + 1,
  );

  // Committed writes through sqlite-store remain visible to the hosted reader after concurrent reads.
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: databasePath, env: state.env },
    { sessionId: "seed-2", updatedAt: 200 },
  );
  const updated = await withSessionHistoryWorkerDatabase(
    { agentId: "main", path: databasePath, env: state.env },
    (owner) =>
      owner.readEntryResult({
        scope: {
          agentId: "main",
          databaseAgentId: "main",
          storePath: databasePath,
          env: state.env,
          sessionKey,
        },
      }),
    sessionStoreLane,
  );
  expect(updated.ok && updated.value?.sessionId).toBe("seed-2");
  expect(closedDatabases).toEqual([]);
  expect(rotateSpy).not.toHaveBeenCalled();

  // Graceful logical rotation of sessionStoreLane detaches its hosted endpoint while
  // keeping a shared host present and leaving subsequent writes and replacement reads operational.
  rotateSpy.mockRestore();
  await sessionStoreLane.pool.rotate();
  const sharedHostAfterRotate = getTrackedWorkerPoolSnapshot().workerCensus.find(
    (row) => row.kind === "shared-worker-host.worker.js",
  );
  expect(sharedHostAfterRotate?.count).toBe(1);
  expect(sharedHostAfterRotate?.hostedEndpoints).toBe(hostedEndpointsBefore - 1);
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath: databasePath, env: state.env },
    { sessionId: "seed-3", updatedAt: 300 },
  );
  const afterStop = await withSessionHistoryWorkerDatabase(
    { agentId: "main", path: databasePath, env: state.env },
    (owner) =>
      owner.readEntryResult({
        scope: {
          agentId: "main",
          databaseAgentId: "main",
          storePath: databasePath,
          env: state.env,
          sessionKey,
        },
      }),
    sessionStoreLane,
  );
  expect(afterStop.ok && afterStop.value?.sessionId).toBe("seed-3");
});

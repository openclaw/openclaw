import { onTestFinished, vi } from "vitest";
import type { SqliteWorkerCommand } from "../../../infra/sqlite-worker-contract.js";
import type { OpenClawStateWorkerOperations } from "../../../state/openclaw-state-worker-contract.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import type { DomainScope } from "../../../state/openclaw-state-worker-store.types.js";
import {
  acknowledgeMockSubagentRegistryWrite,
  createSubagentRunRecord,
} from "../../subagent-test-fixtures.test-helpers.js";
import * as subagentMemory from "./subagent-registry-memory.js";
import { createSubagentRegistrySweeper } from "./subagent-registry-sweeper.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { captureSubagentChildCleanupSource } from "./subagent-session-cleanup.js";

type SweeperOptions = Parameters<typeof createSubagentRegistrySweeper>[0];

export function createSubagentSweeperRun(): SubagentRunRecord {
  return createSubagentRunRecord({
    runId: "interrupted-run",
    childSessionKey: "agent:main:subagent:interrupted",
    childSessionIdentity: { sessionId: "session-id", lifecycleRevision: "session-revision" },
    task: "recover after restart",
    createdAt: Date.now() - 60_000,
    startedAt: Date.now() - 55_000,
  });
}

export function mockSubagentSweeperChildLookup(runs: Map<string, SubagentRunRecord>) {
  return vi
    .spyOn(subagentMemory, "getSubagentRunsForChildSession")
    .mockImplementation((childSessionKey) =>
      [...runs.values()].filter((entry) => entry.childSessionKey === childSessionKey),
    );
}

export function createArchivedSubagentSweeperRun(
  overrides: Partial<SubagentRunRecord> = {},
): SubagentRunRecord {
  return {
    ...createSubagentSweeperRun(),
    cleanup: "delete",
    cleanupCompletedAt: Date.now() - 9_000,
    archiveAtMs: Date.now() - 1,
    execution: { status: "terminal", endedAt: Date.now() - 10_000, outcome: { status: "ok" } },
    ...overrides,
  };
}

export function createSubagentSweeperHarness(
  entry = createSubagentSweeperRun(),
  runs = new Map<string, SubagentRunRecord>(),
  {
    isContinuationCustodyReady = () => true,
    ...sweeperOptions
  }: Partial<
    Pick<SweeperOptions, "countPendingDescendantRuns" | "isContinuationCustodyReady">
  > = {},
) {
  runs.set(entry.runId, entry);
  const execute = stateWorker.runOpenClawStateWorkerOperation;
  const worker = vi
    .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
    .mockImplementation(async (owner, run, options) => {
      options?.assertCurrent?.();
      return run({
        execute: vi
          .fn()
          .mockImplementation(
            async (
              command: SqliteWorkerCommand<OpenClawStateWorkerOperations>,
              executeOptions: Parameters<DomainScope["execute"]>[1],
            ) => {
              if (command.type !== "subagents.persistChanges") {
                return execute(owner, (scope) => scope.execute(command, executeOptions), options);
              }
              await acknowledgeMockSubagentRegistryWrite(
                options?.createAdmission,
                command.input.writeId,
              );
            },
          ),
      });
    });
  const callbacks = {
    sweepPendingLifecycle: vi.fn(),
    completeSubagentRunWithRecovery: vi.fn(),
    notifyContextEngineSubagentEnded: vi.fn(),
    runContextEngineSubagentEnded: vi.fn(),
    callGateway: vi.fn(),
    warn: vi.fn(),
    startSubagentAnnounceCleanupFlow: vi.fn(() => true),
    resumeRequesterSettleWake: vi.fn(),
  };
  const childLookup = mockSubagentSweeperChildLookup(runs);
  const collectorLookup: SweeperOptions["getRunsForCollectorGroup"] = (
    requesterSessionKey,
    groupId,
  ) =>
    [...runs].filter(
      ([, candidate]) =>
        candidate.collect &&
        candidate.groupId === groupId &&
        (candidate.swarmRequesterSessionKey ?? candidate.requesterSessionKey) ===
          requesterSessionKey,
    );
  const cleanupSources: Parameters<typeof captureSubagentChildCleanupSource>[0] = new Map();
  const sweeper = createSubagentRegistrySweeper({
    captureChildCleanupSource: (candidate, currentSession) =>
      captureSubagentChildCleanupSource(cleanupSources, candidate, currentSession),
    isTerminalTailActive: () => false,
    countPendingDescendantRuns: async () => 0,
    ...sweeperOptions,
    ...callbacks,
    runs,
    isContinuationCustodyReady,
    clearPendingLifecycleError: vi.fn(),
    recordAcceptedSubagentSpawnRollback: vi.fn(async () => ({ status: "persisted" as const })),
    releaseAcceptedSubagentSpawnRollback: vi.fn(async () => true),
    rollbackSubagentRunRegistration: vi.fn(async () => true),
    settleFailedQueuedSubagentLaunch: vi.fn(async () => true),
    resumePendingRequesterSettlements: () => false,
    shouldDeferArchive: vi.fn(() => false),
    cleanupCollectorLaunchResources: vi.fn(async () => true),
    retireSupersededRun: vi.fn(),
    retireObligations: vi.fn(async () => {}),
    detachRequester: vi.fn(async () => {}),
    getRunsForChildSession: childLookup,
    getRunsForCollectorGroup: collectorLookup,
  });
  onTestFinished(async () => {
    await sweeper.reset();
    childLookup.mockRestore();
    worker.mockRestore();
  });
  return { ...callbacks, entry, runs, sweeper };
}

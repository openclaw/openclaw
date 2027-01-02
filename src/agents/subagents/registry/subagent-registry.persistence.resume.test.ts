import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./subagent-registry.persistence.mocks.test-support.js";

// oxfmt-ignore
import {
  activateSubagentPersistenceRegistry,
  announceSpy,
  closeSubagentPersistenceFixtureDatabases,
  resetSubagentPersistenceGatewayCalls,
} from "./subagent-registry.persistence-fixture.test-support.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/config.js";
import "./subagent-registry.mocks.shared.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import {
  editStoredSubagentRun,
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import { registerSubagentDismissedRetentionCases } from "./subagent-registry.persistence.retention.test-support.js";
import {
  withSubagentRegistryPersistenceState,
  createOrphanedRequiredDelivery,
} from "./subagent-registry.persistence.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let mod: typeof import("./subagent-registry.test-helpers.js");
let callGatewayModule: typeof import("../../../gateway/call.js");
let restartCustodyModule: typeof import("../../../gateway/session-restart-resume-custody.js");
let agentEventsModule: typeof import("../../../infra/agent-events.js");
let registryConfigModule: typeof import("../../../config/config.js");
let registrySessionCleanupModule: typeof import("../../../test-utils/session-state-cleanup.js");
let registryAgentDbTestModule: typeof import("../../../state/openclaw-agent-db.test-support.js");
let registryStateDbModule: typeof import("../../../state/openclaw-state-db.js");
let observeRootWork: typeof import("./subagent-registry.browser-cleanup.test-support.js").observeRootWork;
let settleOwnedWork: ReturnType<typeof observeRootWork> | undefined;

const readPersistedRun = (runId: string) => loadSubagentRegistryFromSqlite().get(runId);

describe("subagent registry metadata hydration", () => {
  beforeAll(async () => {
    vi.resetModules();
    mod = await import("./subagent-registry.test-helpers.js");
    callGatewayModule = await import("../../../gateway/call.js");
    restartCustodyModule = await import("../../../gateway/session-restart-resume-custody.js");
    agentEventsModule = await import("../../../infra/agent-events.js");
    registryStateDbModule = await import("../../../state/openclaw-state-db.js");
    registryConfigModule = await import("../../../config/config.js");
    registryAgentDbTestModule = await import("../../../state/openclaw-agent-db.test-support.js");
    registrySessionCleanupModule = await import("../../../test-utils/session-state-cleanup.js");
    ({ observeRootWork } = await import("./subagent-registry.browser-cleanup.test-support.js"));
  });

  beforeEach(async () => {
    settleOwnedWork = observeRootWork();
    setRuntimeConfigSnapshot({});
    registryConfigModule.setRuntimeConfigSnapshot({});
    announceSpy.mockClear();
    resetSubagentPersistenceGatewayCalls(callGatewayModule.callGateway);
    await mod.resetSubagentRegistryForTests({ persist: false });
    vi.mocked(agentEventsModule.onAgentEvent)
      .mockReset()
      .mockReturnValue(() => undefined);
  });

  afterEach(async () => {
    try {
      await settleOwnedWork?.();
    } finally {
      settleOwnedWork = undefined;
      vi.restoreAllMocks();
      clearRuntimeConfigSnapshot();
      registryConfigModule.clearRuntimeConfigSnapshot();
    }
  });

  const withRegistryState = <T>(run: (stateDir: string) => Promise<T>) => {
    const stateDir = tempDirs.make("openclaw-subagent-");
    return withSubagentRegistryPersistenceState(
      {
        stateDir,
        resetRegistry: () => mod.resetSubagentRegistryForTests({ persist: false }),
        settleOwnedWork: () => settleOwnedWork?.(true),
        closeDatabases: () =>
          closeSubagentPersistenceFixtureDatabases({
            stateDir,
            cleanupSessionState: registrySessionCleanupModule.cleanupSessionStateForTest,
            listAgentDatabases: registryAgentDbTestModule.listOpenClawAgentDatabasesForTest,
            closeStateDatabase: registryStateDbModule.closeOpenClawStateDatabaseForTest,
          }),
      },
      () => run(stateDir),
    );
  };

  const activateRegistry = () =>
    activateSubagentPersistenceRegistry(mod, callGatewayModule.callGateway);
  const restoreRegistry = async (stateDir: string) => {
    await mod.initSubagentRegistry();
    await activateRegistry();
    const gateway = { resolveGatewayContext: () => gateway as never };
    restartCustodyModule
      .prepareRestartCompletionCustody(
        { context: gateway as never, signal: new AbortController().signal },
        {
          target: {
            agentId: "main",
            physicalAgentId: "main",
            storePath: path.join(stateDir, "agents/main/sessions"),
          },
          entries: [
            {
              sessionKey: "agent:main:main",
              entry: { sessionId: "requester-session", updatedAt: 1 },
            },
          ],
        },
      )
      .resume();
  };
  const saveRuns = (...runs: SubagentRunRecord[]) =>
    saveSubagentRegistryToSqlite(new Map(runs.map((run) => [run.runId, run])));
  it("restores metadata without reloading unchanged retained payloads", async () => {
    await withRegistryState(async () => {
      const endedAt = 1_000;
      const runs = ["unchanged", "retention-changed"].map((runId) =>
        createSubagentRunRecord({
          runId,
          childAgentId: "main",
          requesterAgentId: "main",
          childSessionKey: `agent:main:subagent:${runId}`,
          task: "retained task ".repeat(100),
          endedAt,
          cleanup: "delete",
          cleanupCompletedAt: endedAt,
          archiveAtMs: runId === "unchanged" ? endedAt + 60_000 : endedAt + 120_000,
          delivery: { status: "delivered" },
          completion: { required: true, resultText: "retained result ".repeat(100) },
        }),
      );
      registryConfigModule.setRuntimeConfigSnapshot({
        agents: { defaults: { subagents: { archiveAfterMinutes: 1 } } },
      });
      saveRuns(...runs);
      const reads = await import("./subagent-registry-read-cache.js");
      const payloadReads = vi.spyOn(reads, "readFullSubagentRuns");

      await mod.initSubagentRegistry();

      expect(payloadReads.mock.calls.map(([, selection]) => selection)).toEqual([
        { kind: "ids", runIds: ["retention-changed"] },
      ]);
      for (const original of runs) {
        expect(readPersistedRun(original.runId)).toMatchObject({
          archiveAtMs: endedAt + 60_000,
          task: original.task,
          completion: original.completion,
        });
      }
    });
  });

  const waitForAnnouncement = async () => {
    await vi.waitFor(() => expect(announceSpy).toHaveBeenCalled(), { timeout: 5_000 });
    await settleOwnedWork?.(true);
    expect(announceSpy).toHaveBeenCalledOnce();
  };

  it.each([
    { status: "suspended", suspendedAt: 1, suspendedReason: "expiry" },
    { status: "in_progress", disposition: "session_queued", queueId: "queue-1" },
  ])("delivers an old $status result once after restart", async (oldDelivery) => {
    await withRegistryState(async (stateDir) => {
      const run = createOrphanedRequiredDelivery(oldDelivery.status);
      run.requesterAgentId = "main";
      run.completion = {
        ...run.completion,
        required: true,
        resultText: "retained result ".repeat(2_048),
      };
      saveRuns(run);
      editStoredSubagentRun(run.runId, (stored) => {
        stored.delivery = oldDelivery;
      });

      await restoreRegistry(stateDir);
      await waitForAnnouncement();

      expect(announceSpy.mock.calls[0]?.[0]).toMatchObject({
        runId: run.runId,
        completion: run.completion,
      });
    });
  });

  it.each([
    { status: "pending", requesterDelivery: { state: "waiting" } },
    { status: "delivered" },
  ])("wakes the paused parent of an old $status result once after restart", async (oldDelivery) => {
    await withRegistryState(async (stateDir) => {
      const run = createOrphanedRequiredDelivery("yielded-parent");
      run.requesterAgentId = "main";
      run.cleanup = "keep";
      run.cleanupHandled = true;
      run.cleanupCompletedAt = run.execution.endedAt;
      saveRuns(run);
      editStoredSubagentRun(run.runId, (stored) => {
        stored.delivery = oldDelivery;
        stored.requesterSettleWake = {
          status: "pending",
          attemptCount: 0,
          rearmGeneration: 1,
          batchRunIds: [run.runId],
          requesterYieldBatch: true,
          requesterRunId: "paused-parent",
        };
      });

      await restoreRegistry(stateDir);
      await waitForAnnouncement();

      expect(announceSpy.mock.calls[0]?.[0]).toMatchObject({ runId: run.runId });
    });
  });

  registerSubagentDismissedRetentionCases({
    getRegistry: () => mod,
    withRegistryState,
    announceSpy,
  });
});

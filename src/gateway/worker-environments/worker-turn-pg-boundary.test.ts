import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { WORKER_PROTOCOL_FEATURES } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { assertEngineStoreExecutionAllowed } from "../../infra/database-engine/admission-scope.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { environmentForTunnel } from "./worker-turn-launcher-flow.test-support.js";
import {
  SESSION_ID,
  attachedEnvironment,
  cleanupWorkerTurnLauncherTest,
  createRemoteExecTunnel,
  createWorkerSessionTurnPlacementProvider,
  placements,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
} from "./worker-turn-launcher.test-support.js";

afterAll(closeStateDatabaseForTest);
beforeEach(setupWorkerTurnLauncherTest);
afterEach(() => cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));

it("runs fresh and follow-up remote-exec turns without Gateway-thread database queries", async () => {
  await seedActivePlacement();
  const tunnel = createRemoteExecTunnel();
  const environment = attachedEnvironment();
  environment.bootstrapReceipt = {
    ...environment.bootstrapReceipt!,
    protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
  };
  const provider = createWorkerSessionTurnPlacementProvider({
    placements,
    environments: environmentForTunnel({
      get: () => environment,
      startTunnel: async () => tunnel,
    }),
  });
  const sql = observeMainThreadSql({ onStatement: assertEngineStoreExecutionAllowed });
  const runLocal = vi.fn(async () => {
    sql.expectIdle();
    return { payloads: [{ text: "local reply" }], meta: { durationMs: 1 } };
  });
  try {
    for (const runId of ["fresh-pg-boundary", "followup-pg-boundary"]) {
      const input = turn(runId);
      try {
        await expect(
          provider.executeTurn({ ...sessionTarget, runId: input.runId }, input, runLocal),
        ).resolves.toMatchObject({ payloads: [{ text: "local reply" }] });
      } finally {
        input.preparedRunAdmission.close();
      }
      sql.expectIdle();
    }
    expect(runLocal).toHaveBeenCalledTimes(2);
    expect(tunnel.reconcileWorkspace).toHaveBeenCalledTimes(4);
  } finally {
    sql.restore();
  }
  expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
});

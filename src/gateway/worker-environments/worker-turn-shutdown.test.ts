import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.run-end.test-support.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import * as fixture from "./worker-turn-launcher.test-support.js";

beforeEach(fixture.setupWorkerTurnLauncherTest);
afterEach(async () => {
  resetGatewayWorkAdmission();
  await fixture.cleanupWorkerTurnLauncherTest();
});

it("lets a running remote-exec turn that committed its terminal outcome finish through restart drain", async () => {
  const { placements, SESSION_ID, SESSION_KEY } = fixture;
  await fixture.seedActivePlacement();
  const running = createDeferred();
  const finish = createDeferred();
  const tunnel = fixture.createRemoteExecTunnel();
  const environment = fixture.attachedEnvironment;
  const environments = fixture.workerTurnEnvironments(tunnel, {
    get: environment,
    stopTunnel: vi.fn(async () => {}),
    destroy: vi.fn(async () => environment()),
  });
  const runId = "finishing-turn";
  const turn = fixture.turn(runId);
  const reply = fixture.localReply("finished during drain", 41);
  const runLocal = vi.fn(async () => {
    running.resolve();
    await finish.promise;
    return await reply();
  });
  const attempt = runWithGatewayIndependentRootWorkAdmission(() =>
    fixture
      .createWorkerSessionTurnPlacementProvider({ environments, placements })
      .executeTurn(fixture.workerTurnRequest(runId), turn, runLocal),
  ).catch((error: unknown) => error);
  try {
    await running.promise;
    const operation = getSessionControllerOperation(SESSION_KEY);
    expect(placements.get(SESSION_ID)?.turnClaim).toMatchObject({ owner: "local", runId });
    operation?.freezeAbort();
    markGatewayRestartDraining("stop (SIGTERM)");
    expect(operation?.abortSignal.aborted).toBe(false);
    expect(operation?.result).toBeNull();

    finish.resolve();
    expect(await attempt).toMatchObject({ payloads: [{ text: "finished during drain" }] });
    await expect(waitForSessionRunEnd(SESSION_ID)).resolves.toBe(true);
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(tunnel.reconcileWorkspace).toHaveBeenCalledTimes(2);
    expect(runLocal).toHaveBeenCalledOnce();
    expect(environments.destroy).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    await attempt;
    await waitForSessionRunEnd(SESSION_ID);
    turn.preparedRunAdmission.close();
  }
});

it("keeps an unsaved remote-exec result for the next Gateway when restart drain cancels its save", async () => {
  const { placements, SESSION_ID } = fixture;
  await fixture.seedActivePlacement();
  const cancelled = new Error("node invoke cancelled");
  const tunnel = fixture.createRemoteExecTunnel({
    reconcileWorkspace: vi
      .fn<WorkerTunnelHandle["reconcileWorkspace"]>(async () => {
        markGatewayRestartDraining("stop (SIGTERM)");
        throw cancelled;
      })
      .mockImplementationOnce(fixture.reconcileUnchangedLocalWorkspace),
  });
  const environment = fixture.attachedEnvironment;
  const environments = fixture.workerTurnEnvironments(tunnel, {
    get: environment,
    stopTunnel: vi.fn(async () => {}),
    destroy: vi.fn(async () => environment()),
  });
  const runId = "interrupted-save";
  const turn = fixture.turn(runId);
  try {
    await expect(
      runWithGatewayIndependentRootWorkAdmission(() =>
        fixture
          .createWorkerSessionTurnPlacementProvider({
            environments,
            placements,
            reconcileActivePlacement: async () => {},
          })
          .executeTurn(
            fixture.workerTurnRequest(runId),
            turn,
            fixture.localReply("files written on the device", 41),
          ),
      ),
    ).rejects.toMatchObject({ cause: cancelled });

    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", recoveryError: null });
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([
      expect.objectContaining({ sessionId: SESSION_ID, runId, workspaceAcceptedAtMs: null }),
    ]);
    expect(environments.destroy).not.toHaveBeenCalled();
  } finally {
    await waitForSessionRunEnd(SESSION_ID);
    turn.preparedRunAdmission.close();
  }
});

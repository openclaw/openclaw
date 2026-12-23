import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import * as support from "./service.test-support.js";
import {
  claimAdmission,
  claimService,
  replaceClaim,
  seedClaim,
  turnRequests,
} from "./worker-turn-rpc-fixtures.test-support.js";

type WorkerEnvironmentServiceOptions = support.WorkerEnvironmentServiceOptions;
const fenced = { ok: false, closeReason: "placement-mismatch" };
const invalidCredential = { ok: false, reason: "invalid-credential" };
const inferenceSink = (connectionId: string) => ({ connectionId, send: vi.fn() });

describe("worker environment service", () => {
  support.setupWorkerEnvironmentServiceSuite();
  it.each(["inherited", "revoked"] as const)(
    "keeps %s claims recovery-only across every worker authority surface",
    async (source) => {
      const environmentId = "worker-inherited-claim";
      const sessionId = "session-inherited-claim";
      const { claim, store, environmentIdentity } = await seedClaim(environmentId, sessionId);
      await store.authorizeWorkerTurnTools(claim, ["sessions_send"]);
      await store.updateAckCursors({ claim, liveEvent: 1 });
      const preRestartService = claimService(store);
      const recoveryCredential = await preRestartService.acquireTurnCredential(claim);
      await preRestartService.stop();
      await store.handoffWorkspaceResultRecovery(claim);

      const restartedStore = createWorkerSessionPlacementStore({
        database: support.testState.stateDb,
      });
      const gate = createWorkerSessionPlacementGate(restartedStore, {
        recoveryPlacements: source === "inherited" ? await restartedStore.listAsync() : [],
      });
      if (source === "revoked") {
        gate.fenceWorkerTurnForRecovery(claim);
      }
      const executeInference = vi.fn<WorkerEnvironmentServiceOptions["executeInference"]>();
      const createGatewayTools =
        vi.fn<NonNullable<WorkerEnvironmentServiceOptions["createGatewayTools"]>>();
      const liveEvents = support.createLiveEvents();
      const workerService = support.createService(support.createProvider(), {
        executeInference,
        createGatewayTools,
        liveEvents,
        placementStore: gate,
      });
      const identity = {
        ...environmentIdentity,
        runId: claim.runId,
        turnClaim: claim,
      };
      const admission = claimAdmission(claim, recoveryCredential.credential);
      const rpc = turnRequests(identity, workerService);

      expect(restartedStore.validateTurnClaim(claim)).toBe(true);
      expect(await restartedStore.listPendingWorkspaceResultsAsync()).toHaveLength(1);
      await expect(workerService.admitWorker(admission)).resolves.toEqual({
        ok: false,
        reason: "placement-mismatch",
      });
      expect(await workerService.acknowledgeCredentialDelivery(recoveryCredential)).toBe(false);
      expect(workerService.validateWorkerConnection(identity)).toBe("placement-mismatch");
      for (const request of [
        () => rpc.transcript("stale"),
        () => rpc.assistant("stale"),
        () =>
          workerService.startInference(
            identity,
            support.inferenceRequest(identity),
            inferenceSink("inherited-claim"),
          ),
        () =>
          workerService.invokeGatewayTool(
            identity,
            {
              generation: "stale-surface",
              toolId: "send",
              toolCallId: "inherited-tool",
              arguments: { sessionKey: "agent:main:target", message: "stale" },
            },
            { send: vi.fn() },
          ),
        () => workerService.getToolSurface(identity),
        () =>
          workerService.cancelGatewayTool(identity, {
            generation: "stale-surface",
            toolCallId: "inherited-tool",
          }),
      ]) {
        await expect(request()).resolves.toEqual(fenced);
      }
      expect(executeInference).not.toHaveBeenCalled();
      expect(createGatewayTools).not.toHaveBeenCalled();
    },
  );

  it("binds credentials and reconnect identities to the exact replacement claim", async () => {
    const environmentId = "worker-claim-credential";
    const sessionId = "session-claim-credential";
    const { claim: first, store } = await seedClaim(environmentId, sessionId);
    const workerService = claimService(store);
    const firstCredential = await workerService.acquireTurnCredential(first);
    const admission = claimAdmission(first, firstCredential.credential);
    for (const attemptedSession of [sessionId, "session-unknown"]) {
      await expect(
        workerService.admitWorker({
          ...admission,
          credential: "invalid-worker-credential",
          sessionId: attemptedSession,
          runId: "run-unknown",
        }),
      ).resolves.toEqual(invalidCredential);
    }
    await expect(
      workerService.admitWorker({ ...admission, runId: "run-unknown" }),
    ).resolves.toEqual({ ok: false, reason: "placement-mismatch" });
    const firstAdmission = await workerService.admitWorker(admission);
    expect(firstAdmission).toMatchObject({ ok: true, identity: { turnClaim: first } });
    await store.releaseTurn(first);
    const second = await replaceClaim(store, first, "claim-replacement");

    expect(await workerService.acknowledgeCredentialDelivery(firstCredential)).toBe(false);
    await expect(workerService.admitWorker(admission)).resolves.toEqual(invalidCredential);
    assert(firstAdmission.ok, "first exact worker admission failed");
    expect(workerService.validateWorkerConnection(firstAdmission.identity)).toBe(
      "placement-mismatch",
    );

    const secondCredential = await workerService.acquireTurnCredential(second);
    expect(await workerService.acknowledgeCredentialDelivery(secondCredential)).toBe(true);
    const secondAdmission = { ...admission, credential: secondCredential.credential };
    await expect(workerService.admitWorker(secondAdmission)).resolves.toMatchObject({
      ok: true,
      identity: { turnClaim: second },
    });
    await expect(workerService.admitWorker(secondAdmission)).resolves.toMatchObject({ ok: true });
  });
});

import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { createChannelIngressQueue } from "../channels/message/ingress-queue.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import * as sessionReaders from "../config/sessions/session-transcript-worker-resources.js";
import { stopCronMaintenance } from "../cron/maintenance.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import * as stateRead from "../state/openclaw-state-db-readonly.js";
import * as maintenanceRuntime from "./server-maintenance.js";
import * as backgroundHealth from "./server/health-refresh-admission.js";
import { watchRowFacts } from "./session-row-projection.read-fixture.test-support.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.server.js";

installGatewayTestHooks({ scope: "suite" });

it("returns passive health, clean session descriptions, and PR subscription acknowledgments before SQLite work finishes", async ({
  signal,
}) => {
  vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
  const token = "resident-rpc-proof-token";
  const key = "agent:main:resident";
  const otherKey = "agent:main:dirty";
  for (const sessionKey of [key, otherKey]) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey },
      {
        sessionId: sessionKey,
        updatedAt: 1,
        label: sessionKey,
      },
    );
  }

  const { collectGatewayHealthSnapshot } = await import("./health/collector.js");
  const collector = vi.mocked(collectGatewayHealthSnapshot);
  const originalCollector = collector.getMockImplementation()!;
  const actual =
    await vi.importActual<typeof import("./health/collector.js")>("./health/collector.js");
  collector.mockImplementation(actual.collectGatewayHealthSnapshot);
  const backgroundRefresh = vi
    .spyOn(backgroundHealth, "shouldScheduleBackgroundHealthRefresh")
    .mockReturnValue(false);
  const startMaintenance = maintenanceRuntime.startGatewayMaintenanceTimers;
  const maintenanceStarted = createDeferred<ReturnType<typeof startMaintenance>>();
  const maintenanceSpy = vi
    .spyOn(maintenanceRuntime, "startGatewayMaintenanceTimers")
    .mockImplementation((params) => {
      const maintenance = startMaintenance(params);
      maintenanceStarted.resolve(maintenance);
      return maintenance;
    });
  const gateway = await createGatewaySuiteHarness({
    serverOptions: { bind: "loopback", auth: { mode: "token", token } },
  });
  try {
    await gateway.server.startupSettled;
    const maintenance = await withinTest(maintenanceStarted.promise, signal);
    await maintenance.stopPeriodicTasks();
    await stopCronMaintenance();
    const ws = await gateway.openWs();
    await connectOk(ws, { token, scopes: ["operator.read"] });
    const describe = () => rpcReq(ws, "sessions.describe", { key }, signal);
    const subscribe = () =>
      rpcReq(ws, "controlUi.sessionPullRequests.subscribe", { sessionKeys: [key] }, signal);
    const subscription = await subscribe();
    expect(subscription.ok, JSON.stringify(subscription.error)).toBe(true);
    expect(subscription.payload).toEqual({ subscribed: true });
    const warm = await describe();
    expect(warm).toMatchObject({ ok: true, payload: { session: { key, label: key } } });

    const held = createDeferred();
    const releaseRows = createDeferred();
    const rowRead = watchRowFacts((owner) => async (input) => {
      if (input.sessionKeys.includes(otherKey)) {
        held.resolve();
      }
      await releaseRows.promise;
      return owner.readRowFacts(input);
    });
    sessionChanges.emit({
      agentId: "main",
      sessionKey: otherKey,
      storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
      factsInvalidated: true,
    });
    const dirtyDescribe = rpcReq(ws, "sessions.describe", { key: otherKey }, signal);
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          held.promise,
          dirtyDescribe,
          "Dirty session did not read row facts",
        ),
        signal,
      );
      const inventoryRead = vi.fn();
      const readCandidates = sessionReaders.withSessionHistoryWorkerReadCandidates;
      const inventorySpy = vi
        .spyOn(sessionReaders, "withSessionHistoryWorkerReadCandidates")
        .mockImplementation((candidates, operation, lane, requestSignal, pointRead) =>
          readCandidates(
            candidates,
            (scope) =>
              operation({
                ...scope,
                readTargetInventory(input) {
                  inventoryRead();
                  return scope.readTargetInventory(input);
                },
              }),
            lane,
            requestSignal,
            pointRead,
          ),
        );
      try {
        const reply = await withinTest(describe(), signal);
        expect(reply.ok).toBe(true);
        expect(reply.payload).toEqual(warm.payload);
        const ack = await withinTest(subscribe(), signal);
        expect(ack).toMatchObject({ ok: true, payload: { subscribed: true } });
        expect(inventoryRead).not.toHaveBeenCalled();
      } finally {
        inventorySpy.mockRestore();
      }
    } finally {
      releaseRows.resolve();
      await Promise.allSettled([dirtyDescribe]);
      rowRead.mockRestore();
    }
    expect(await dirtyDescribe).toMatchObject({
      ok: true,
      payload: { session: { key: otherKey, label: otherKey } },
    });
    expect((await describe()).payload).toEqual(warm.payload);

    const health = (probe = false) => rpcReq(ws, "health", { probe }, signal);
    const published = await health(true);
    expect(published.ok, JSON.stringify(published.error)).toBe(true);
    expect(published.payload).toHaveProperty("sessions");
    expect(published.payload?.ts).toBeGreaterThan(0);
    const reading = createDeferred();
    const release = createDeferred();
    let probeStarted = false;
    let readBeforeProbe = false;
    const execute = stateRead.executeExistingOpenClawStateRead;
    const read = vi
      .spyOn(stateRead, "executeExistingOpenClawStateRead")
      .mockImplementation(async (...args) => {
        if (args[1].type === "channelIngress.health") {
          readBeforeProbe ||= !probeStarted;
          reading.resolve();
          await release.promise;
        }
        return execute(...args);
      });
    const probe = (async () => {
      const ingress = createChannelIngressQueue<{ text: string }>({
        channelId: "telegram",
        accountId: "synthetic",
      });
      await ingress.enqueue("queued", { text: "synthetic" });
      const claim = await ingress.claim("queued", { ownerId: "fixture" });
      if (!claim) {
        throw new Error("Expected an ingress claim for the synthetic event");
      }
      await ingress.fail(claim, { reason: "handler-error", failedAt: 50_000 });
      probeStarted = true;
      return health(true);
    })();
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          reading.promise,
          probe,
          "Health probe did not read ingress SQLite",
        ),
        signal,
      );
      expect(readBeforeProbe, "Expected the explicit health probe").toBe(false);
      const passive = await withinTest(health(), signal);
      expect(passive).toMatchObject({
        ok: true,
        payload: { coreReady: expect.any(Boolean) },
      });
      expect(passive.payload?.ts).toBeGreaterThan(0);
      expect(passive.payload?.deliveryQueues).toEqual(published.payload?.deliveryQueues);
    } finally {
      release.resolve();
      await Promise.allSettled([probe]);
      read.mockRestore();
    }
    const refreshed = await probe;
    const healthy = await health();
    expect(healthy).toMatchObject({
      ok: true,
      payload: {
        deliveryQueues: { ingressFailed: [{ count: 1 }] },
      },
    });
    expect(healthy.payload?.deliveryQueues).toEqual(refreshed.payload?.deliveryQueues);
  } finally {
    maintenanceSpy.mockRestore();
    await gateway.close();
    backgroundRefresh.mockRestore();
    collector.mockImplementation(originalCollector);
  }
});

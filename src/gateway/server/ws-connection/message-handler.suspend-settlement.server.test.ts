import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { resolveClientCredentialStorePath } from "../../../infra/client-credential-paths.js";
import { withDevicePairingLock } from "../../../infra/device-pairing-lock.js";
import { getPairedDevice, updatePairedDeviceMetadata } from "../../../infra/device-pairing.js";
import {
  prepareGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
} from "../../../infra/gateway-suspend-coordinator.js";
import { beginLifecycleWriteCustody } from "../../../infra/lifecycle-write-custody.js";
import {
  getActiveGatewayRootWorkHolders,
  getGatewaySuspendAdmissionPhase,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { pairOperatorDeviceFixture } from "../../paired-device.test-support.js";
import { createSignedDevice } from "../../request-frame.test-support.js";
import * as lazyCoreHandlers from "../../server-methods/lazy-core-handlers.js";
import { createContext } from "../../server-plugin-in-process-dispatch.test-support.js";
import { GatewayRequestEntryLifetime } from "../../server-request-entry.js";
import { createGatewaySnapshotFixture } from "../health-state.test-support.js";
import type { GatewayTestResponseFrame } from "./authenticated-request-dispatch.test-support.js";
import {
  attachGatewayHarness,
  BACKEND_CONNECT_PARAMS,
  createHealthSummary,
  waitForFast,
  withGatewayTestState,
} from "./message-handler.post-connect-health.test-support.js";

// mock-isolation: Health data is fixed; handshake, pairing, request dispatch and suspension are real.
vi.mock("../health-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../health-state.js")>()),
  buildGatewaySnapshot: () => createGatewaySnapshotFixture(),
  getHealthCache: () => createHealthSummary(),
  getHealthVersion: () => 1,
}));

afterEach(() => {
  resetGatewaySuspendCoordinatorForLifecycleRestart();
  resetGatewayWorkAdmission();
  vi.restoreAllMocks();
});

async function pairedConnection(deferSocketSend = false, changedMetadata = true) {
  const cfg = { gateway: { auth: { mode: "token" as const, token: "suspend-fixture" } } };
  setRuntimeConfigSnapshot(cfg);
  const scopes = ["operator.admin"];
  const deviceOptions = {
    identityPath: resolveClientCredentialStorePath(process.env),
    clientId: "cli",
    clientMode: "cli",
    scopes,
  };
  const { issued, identity } = await pairOperatorDeviceFixture({
    ...deviceOptions,
    tokenScopes: scopes,
    callerScopes: scopes,
  });
  if (!issued.ok) {
    throw new Error("Expected an approved device");
  }
  await updatePairedDeviceMetadata(identity.deviceId, {
    platform: "test",
    lastSeenAtMs: Date.now(),
    lastSeenReason: "connect",
  });
  const { device } = await createSignedDevice({
    ...deviceOptions,
    token: issued.entry.token,
    nonce: "suspend-settlement",
  });
  const lifetime = new GatewayRequestEntryLifetime();
  const context = createContext([], () => cfg);
  Object.assign(context, {
    requestEntryLifetime: lifetime,
    getHealthCache: createHealthSummary,
    refreshHealthSnapshot: async () => createHealthSummary(),
    logHealth: context.logGateway,
    cron: {
      pauseScheduling: vi.fn(),
      resumeScheduling: vi.fn(),
      getSuspensionBlockerCount: () => 0,
    },
  });
  const harness = attachGatewayHarness({
    connId: "suspend-settlement",
    connectNonce: "suspend-settlement",
    deferSocketSend,
    resolvedAuth: { mode: "token", token: "suspend-fixture", allowTailscale: false },
    requestContext: context,
  });
  const connectParams = {
    ...BACKEND_CONNECT_PARAMS,
    client: {
      id: "cli",
      mode: "cli",
      version: "dev",
      platform: "test",
      displayName: changedMetadata ? "After hello" : undefined,
    },
    scopes,
    device,
    auth: { deviceToken: issued.entry.token },
  };
  return {
    harness,
    lifetime,
    context,
    connectParams,
    deviceId: identity.deviceId,
    connect: () => harness.sendConnect("hello", connectParams),
  };
}

async function holdPairingWrite() {
  const entered = createDeferred();
  const release = createDeferred();
  const done = withDevicePairingLock(async () => {
    entered.resolve();
    await release.promise;
  }, "suspend-settlement-fixture");
  await entered.promise;
  return { release: release.resolve, done };
}

function response(harness: ReturnType<typeof attachGatewayHarness>, id: string) {
  return (harness.frames as GatewayTestResponseFrame[]).find((frame) => frame.id === id);
}

async function waitForResponse(harness: ReturnType<typeof attachGatewayHarness>, id: string) {
  await waitForFast(() => expect(response(harness, id)).toBeDefined());
  return response(harness, id)!;
}

async function waitForPrepare(harness: ReturnType<typeof attachGatewayHarness>) {
  await waitForFast(() =>
    expect(
      response(harness, "prepare") ||
        getActiveGatewayRootWorkHolders().some((holder) =>
          holder.includes("ws:gateway.suspend.prepare"),
        ),
    ).toBeTruthy(),
  );
}

it.each(["changed", "unchanged"] as const)(
  "waits for %s metadata and token use before prepare can be ready",
  async (metadata) => {
    await withGatewayTestState({ label: "suspend-pipelined-settlement" }, async () => {
      const changed = metadata === "changed";
      const { harness, deviceId, connect } = await pairedConnection(true, changed);
      expect((await getPairedDevice(deviceId))?.tokens?.operator?.lastUsedAtMs).toBeUndefined();
      const gate = await holdPairingWrite();
      try {
        connect();
        if (changed) {
          harness.sendRequest("prepare", "gateway.suspend.prepare", { requestId: "pipelined" });
        }
        harness.sendRequest("health", "health");
        await waitForFast(() => expect(harness.socketSend).toHaveBeenCalledOnce());
        expect(response(harness, "hello")).toMatchObject({
          ok: true,
          payload: { auth: { method: "device-token" } },
        });
        expect(response(harness, "prepare")).toBeUndefined();
        expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
        harness.finishSocketSend();
        expect(await waitForResponse(harness, "health")).toMatchObject({ ok: true });
        if (!changed) {
          harness.sendRequest("prime-suspend", "gateway.suspend.status", {
            suspensionId: "absent",
          });
          expect(await waitForResponse(harness, "prime-suspend")).toMatchObject({
            ok: true,
            payload: { status: "running" },
          });
          await waitForFast(() =>
            expect(
              getActiveGatewayRootWorkHolders().some(
                (holder) => holder === "ws:health" || holder === "ws:gateway.suspend.status",
              ),
            ).toBe(false),
          );
          harness.sendRequest("prepare", "gateway.suspend.prepare", { requestId: "unchanged" });
        }
        await waitForPrepare(harness);
        expect((await getPairedDevice(deviceId))?.tokens?.operator?.lastUsedAtMs).toBeUndefined();
        expect(response(harness, "prepare")).toBeUndefined();
        expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
        gate.release();
        expect(await waitForResponse(harness, "prepare")).toMatchObject({
          ok: true,
          payload: { status: "ready", activeCount: 0, blockers: [] },
        });
        const persisted = await getPairedDevice(deviceId);
        expect(persisted?.displayName).toBe(changed ? "After hello" : undefined);
        expect(persisted?.tokens?.operator?.lastUsedAtMs).toEqual(expect.any(Number));
        if (!changed) {
          expect(persisted).toMatchObject({
            lastSeenAtMs: persisted?.tokens?.operator?.lastUsedAtMs,
            lastSeenReason: "device-token-auth",
          });
        }
      } finally {
        gate.release();
        await gate.done;
      }
    });
  },
);

it("preserves the latest metadata from overlapping connections of one paired identity", async () => {
  await withGatewayTestState({ label: "suspend-latest-metadata" }, async () => {
    const { harness, context, connectParams, deviceId, connect } = await pairedConnection();
    const later = attachGatewayHarness({
      connId: "later-cli",
      connectNonce: "suspend-settlement",
      resolvedAuth: { mode: "token", token: "suspend-fixture", allowTailscale: false },
      requestContext: context,
    });
    const gate = await holdPairingWrite();
    try {
      connect();
      harness.sendRequest("health", "health");
      expect(await waitForResponse(harness, "health")).toMatchObject({ ok: true });
      expect(response(harness, "hello")).toMatchObject({
        ok: true,
        payload: { auth: { method: "device-token" } },
      });
      later.sendConnect("later-hello", {
        ...connectParams,
        client: { ...connectParams.client, displayName: undefined },
      });
      later.sendRequest("health", "health");
      expect(await waitForResponse(later, "health")).toMatchObject({ ok: true });
      expect(response(later, "later-hello")).toMatchObject({
        ok: true,
        payload: { auth: { method: "device-token" } },
      });
      expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
      gate.release();
      await Promise.all([harness.runWhenIdle(), later.runWhenIdle()]);
      expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
    } finally {
      gate.release();
      await gate.done;
    }
  });
});

it("preserves an unrelated root after the reconnect writes settle", async () => {
  await withGatewayTestState({ label: "suspend-unrelated-root" }, async () => {
    const { harness, deviceId, connect } = await pairedConnection();
    const unrelated = tryBeginGatewayRootWorkAdmission("unrelated-fixture");
    expect(unrelated).not.toBeNull();
    const gate = await holdPairingWrite();
    try {
      connect();
      harness.sendRequest("prepare", "gateway.suspend.prepare", { requestId: "unrelated" });
      await waitForPrepare(harness);
      gate.release();
      expect(await waitForResponse(harness, "prepare")).toMatchObject({
        ok: true,
        payload: {
          status: "busy",
          blockers: [expect.objectContaining({ kind: "root-request", count: 1 })],
        },
      });
      expect((await getPairedDevice(deviceId))?.displayName).toBe("After hello");
      unrelated?.release();
      harness.sendRequest("again", "gateway.suspend.prepare", { requestId: "unrelated" });
      expect(await waitForResponse(harness, "again")).toMatchObject({
        ok: true,
        payload: { status: "ready" },
      });
    } finally {
      unrelated?.release();
      gate.release();
      await gate.done;
    }
  });
});

it.each(["prepared", "draining"] as const)(
  "keeps reconnect control RPCs responsive with initialization parked during %s",
  async (phase) => {
    await withGatewayTestState({ label: "suspend-control-reconnect" }, async () => {
      const { harness, context, deviceId, connect } = await pairedConnection();
      const releaseWrite = phase === "draining" ? beginLifecycleWriteCustody("backup") : () => {};
      const held = prepareGatewaySuspend({
        requestId: "held",
        drain: phase === "draining",
        pauseScheduling: () => context.cron.pauseScheduling(),
        resumeScheduling: () => context.cron.resumeScheduling(),
      });
      expect(held.status).toBe(phase === "prepared" ? "ready" : "draining");
      if (!("suspensionId" in held)) {
        throw new Error("Expected a held suspension");
      }
      const gate = await holdPairingWrite();
      try {
        connect();
        harness.sendRequest("status", "gateway.suspend.status", {
          suspensionId: held.suspensionId,
        });
        expect(await waitForResponse(harness, "status")).toMatchObject({
          ok: true,
          payload: { status: held.status },
        });
        expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
        harness.sendRequest("prepare", "gateway.suspend.prepare", {
          requestId: "held",
          drain: phase === "draining",
        });
        expect(await waitForResponse(harness, "prepare")).toMatchObject({
          ok: true,
          payload: { status: held.status },
        });
        harness.sendRequest("resume", "gateway.suspend.resume", {
          suspensionId: held.suspensionId,
        });
        expect(await waitForResponse(harness, "resume")).toMatchObject({
          ok: true,
          payload: { resumed: true },
        });
        releaseWrite();
        await waitForFast(() => expect(getActiveGatewayRootWorkHolders()).toContain("ws:preauth"));
        const preparationEntered = createDeferred();
        const prepareHandler = lazyCoreHandlers.prepareGatewayRequestHandler;
        vi.spyOn(lazyCoreHandlers, "prepareGatewayRequestHandler").mockImplementation(
          (handler, entry, options) => {
            const prepare = options?.prepareDispatchCurrent;
            return prepareHandler(
              handler,
              entry,
              prepare
                ? {
                    prepareDispatchCurrent: () => {
                      const pending = prepare();
                      preparationEntered.resolve();
                      return pending;
                    },
                  }
                : options,
            );
          },
        );
        harness.sendRequest("prepare-after-resume", "gateway.suspend.prepare", {
          requestId: "after-resume",
        });
        await preparationEntered.promise;
        harness.sendRequest("preparation-checkpoint", "gateway.suspend.status", {
          suspensionId: "absent",
        });
        expect(await waitForResponse(harness, "preparation-checkpoint")).toMatchObject({
          ok: true,
          payload: { status: "running" },
        });
        expect(response(harness, "prepare-after-resume")).toBeUndefined();
        expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
        gate.release();
        expect(await waitForResponse(harness, "prepare-after-resume")).toMatchObject({
          ok: true,
          payload: { status: "ready", activeCount: 0, blockers: [] },
        });
        await harness.runWhenIdle();
        expect((await getPairedDevice(deviceId))?.displayName).toBe("After hello");
      } finally {
        gate.release();
        await gate.done;
        releaseWrite();
      }
    });
  },
);

it.each(["disconnect", "shutdown"] as const)(
  "cancels the prepare wait on %s without dropping accepted writes",
  async (reason) => {
    await withGatewayTestState({ label: "suspend-cancel-wait" }, async () => {
      const { harness, lifetime, deviceId, connect } = await pairedConnection();
      const gate = await holdPairingWrite();
      try {
        connect();
        harness.sendRequest("prepare", "gateway.suspend.prepare", { requestId: "cancelled" });
        await waitForPrepare(harness);
        expect(response(harness, "prepare")).toBeUndefined();
        if (reason === "disconnect") {
          harness.close();
        } else {
          lifetime.beginClose();
        }
        await lifetime.waitForPendingEntries();
        expect(harness.connectionWork.hasPendingWork).toBe(true);
        expect((await getPairedDevice(deviceId))?.displayName).toBeUndefined();
        expect(
          getActiveGatewayRootWorkHolders().some((holder) =>
            holder.includes("ws:gateway.suspend.prepare"),
          ),
        ).toBe(false);
        gate.release();
        await harness.runWhenIdle();
        expect((await getPairedDevice(deviceId))?.displayName).toBe("After hello");
        expect(response(harness, "prepare")).not.toMatchObject({ payload: { status: "ready" } });
      } finally {
        gate.release();
        await gate.done;
      }
    });
  },
);

it("does not suspend after logical close before the socket close event", async () => {
  await withGatewayTestState({ label: "suspend-logical-close" }, async () => {
    const { harness, context, deviceId, connect } = await pairedConnection();
    const pauseScheduling = vi.spyOn(context.cron, "pauseScheduling");
    const connection = new AbortController();
    const gate = await holdPairingWrite();
    try {
      connect();
      harness.sendRequest("health", "health");
      expect(await waitForResponse(harness, "health")).toMatchObject({ ok: true });
      const client = harness.client;
      if (!client || typeof client !== "object") {
        throw new Error("Expected a connected client");
      }
      Object.assign(client, { connectionSignal: connection.signal });
      harness.sendRequest("prepare", "gateway.suspend.prepare", { requestId: "logical-close" });
      await waitForPrepare(harness);
      expect(response(harness, "prepare")).toBeUndefined();
      connection.abort();
      gate.release();
      await harness.runWhenIdle();
      expect(response(harness, "prepare")).not.toMatchObject({ payload: { status: "ready" } });
      expect(pauseScheduling).not.toHaveBeenCalled();
      expect(getGatewaySuspendAdmissionPhase()).toBe("accepting");
      expect((await getPairedDevice(deviceId))?.displayName).toBe("After hello");
    } finally {
      gate.release();
      await gate.done;
    }
  });
});

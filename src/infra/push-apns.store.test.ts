import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectChatContext } from "../gateway/server-chat.agent-events.test-helpers.js";
import {
  maybeWakeNodeWithApns,
  maybeSendNodeWakeNudge,
} from "../gateway/server-methods/nodes.wake.js";
import { pushHandlers } from "../gateway/server-methods/push.js";
import { registerNodeApnsEvent } from "../gateway/server-node-events-apns.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { captureNodePairingGeneration } from "./device-pairing-node-state.js";
import {
  captureDevicePairingPublication,
  findPublishedNodePairingLifetime,
  getPublishedPairedDeviceBinding,
  peekPublishedNodePairingLifetime,
} from "./device-pairing-publication.js";
import {
  loadDevicePairingStoreState,
  persistDevicePairingStoreState,
} from "./device-pairing-store.js";
import {
  removePairedDevice,
  resolveNodePairingGeneration,
  type PairedDevice,
} from "./device-pairing.js";
import {
  ApnsRegistrationPairingChangedError,
  clearApnsRegistrationIfCurrent,
  loadApnsRegistration,
  loadApnsRegistrations,
  sendApnsAgentFinished,
  sendApnsAlert,
  registerApnsRegistration,
} from "./push-apns.js";
import { mockApnsRelayFetch, mockApnsRelayIdentity } from "./push-apns.relay.test-support.js";
import * as workerAdmission from "./sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "./sqlite-worker-owner-probe.test-support.js";

const tempDirs = createTrackedTempDirs();
const APNS_DEVICE_IDENTIFIER = "ABCD1234ABCD1234ABCD1234ABCD1234";
const relayParams = {
  nodeId: "ios-node-relay",
  transport: "relay" as const,
  relayHandle: "relay-handle-123",
  sendGrant: "send-grant-123",
  installationId: "install-123",
  topic: "ai.openclaw.ios",
  environment: "production",
  distribution: "official",
};

let baseDir: string;
beforeEach(async () => {
  baseDir = await tempDirs.make("openclaw-push-apns-store-test-");
});

function pairDevice(nodeId: string, generation: "a" | "b", profileId?: string) {
  const next = generation === "b" ? 1 : 0;
  const device: PairedDevice = {
    deviceId: nodeId,
    publicKey: `public-key-generation-${generation}`,
    role: "node",
    roles: ["node"],
    tokens: {
      node: {
        token: `node-token-generation-${generation}`,
        role: "node",
        scopes: [],
        createdAtMs: 100 + next,
        ...(profileId
          ? {
              person: {
                profileId,
                deviceScopes: [],
                authPolicy: { generation: "test", grantGeneration: "test" },
              },
            }
          : {}),
      },
    },
    nodeSurface: { createdAtMs: 200, approvedAtMs: 300 + next },
    createdAtMs: 50,
    approvedAtMs: 300,
  };
  persistDevicePairingStoreState(
    {
      pendingById: {},
      pairedByDeviceId: {
        ...loadDevicePairingStoreState(baseDir).pairedByDeviceId,
        [nodeId]: device,
      },
    },
    baseDir,
    "paired",
  );
  const pairing = resolveNodePairingGeneration(device);
  if (!pairing) {
    throw new Error("expected node pairing generation");
  }
  return pairing.key;
}

function clearRegistration(registration: Awaited<ReturnType<typeof registerApnsRegistration>>) {
  return clearApnsRegistrationIfCurrent({ nodeId: registration.nodeId, registration, baseDir });
}

type DirectParams = Extract<Parameters<typeof registerApnsRegistration>[0], { token: string }>;
async function registerDirect(params: Partial<DirectParams> = {}) {
  return await registerApnsRegistration({
    nodeId: "ios-node-1",
    baseDir,
    token: APNS_DEVICE_IDENTIFIER,
    topic: "ai.openclaw.ios",
    ...params,
    transport: "direct",
  });
}

function load(nodeId = "ios-node-1") {
  return loadApnsRegistration(nodeId, baseDir);
}

function registerRelay(
  overrides: Partial<
    Extract<Parameters<typeof registerApnsRegistration>[0], { transport: "relay" }>
  > = {},
) {
  return registerApnsRegistration({ ...relayParams, baseDir, ...overrides });
}

function databaseEnv() {
  return { ...process.env, OPENCLAW_STATE_DIR: baseDir };
}

function queryRegistration(table: string, nodeId = "ios-node-1") {
  return openOpenClawStateDatabase({ env: databaseEnv() })
    .db.prepare(`SELECT * FROM ${table} WHERE node_id = ?`)
    .get(nodeId);
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await closeStateDatabaseForTest();
  await tempDirs.cleanup();
});

describe("push APNs registration store", () => {
  async function pairedRelay(cold = false, nodeId = relayParams.nodeId) {
    vi.stubEnv("OPENCLAW_STATE_DIR", baseDir);
    const generation = pairDevice(nodeId, "a");
    const gatewayDeviceId = mockApnsRelayIdentity().deviceId;
    const relayOrigin = "https://relay.example.test";
    let configuredUrl = relayOrigin;
    const getRuntimeConfig = () => ({
      gateway: { push: { apns: { relay: { baseUrl: configuredUrl } } } },
    });
    const configureRelay = (url: string) => {
      configuredUrl = url;
    };
    const publish = (fields: Record<string, unknown> = {}, key = generation) =>
      registerNodeApnsEvent(
        { logGateway: { warn: vi.fn() }, getRuntimeConfig },
        nodeId,
        { ...relayParams, gatewayDeviceId, relayOrigin, ...fields },
        {
          resolveApnsRegistrationGeneration: async () =>
            (await captureNodePairingGeneration(nodeId))?.key === key ? key : null,
        },
      );
    if (cold) {
      await registerRelay({ nodeId, relayOrigin, expectedPairingGeneration: generation });
    } else {
      await expect(publish()).resolves.toBe("registered");
    }
    const push = async () => {
      const respond = vi.fn();
      await pushHandlers["push.test"]({
        params: { nodeId },
        respond,
        client: null,
        req: { type: "req", id: "test", method: "push.test" },
        isWebchatConnect: () => false,
        context: createDirectChatContext({ getRuntimeConfig }),
      });
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ transport: "relay" }),
        undefined,
      );
      return respond.mock.calls[0]?.[1];
    };
    const reject = async () => {
      const rejection = { ok: false, status: 410, reason: "Unregistered" };
      const send = mockApnsRelayFetch(rejection);
      await expect(push()).resolves.toMatchObject(rejection);
      expect(send).toHaveBeenCalledOnce();
    };
    return { nodeId, publish, push, reject, configureRelay };
  }

  it("does not acknowledge the same relay enrollment after APNs reports Unregistered", async () => {
    const { nodeId, publish, push, reject } = await pairedRelay();
    for (const [http, body] of [
      [200, { ok: false, status: 503, reason: "ServiceUnavailable" }],
      [503, { ok: false, status: 410, reason: "Unregistered" }],
      [410, { reason: "Unregistered" }],
      [200, { ok: true, status: 410, reason: "Unregistered" }],
      [200, { ok: false, status: 410, reason: "Other" }],
      [200, { ok: false, status: 410.5, reason: "Unregistered" }],
      [200, { ok: false, status: 410, reason: "Unregistered", environment: "sandbox" }],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(body, { status: http })),
      );
      await push();
      await expect(publish()).resolves.toBe("registered");
    }
    const row = await load(nodeId);
    await reject();
    await expect(Promise.all([publish(), publish()])).resolves.toEqual([
      "relay_renew_once",
      "relay_registration_stale",
    ]);
    const repeat = mockApnsRelayFetch({ ok: true, status: 200 });
    await expect(push()).resolves.toMatchObject({ ok: false, status: 410, reason: "Unregistered" });
    expect(repeat).not.toHaveBeenCalled();
    await expect(publish({ sendGrant: "rotated-grant" })).resolves.toBe("relay_registration_stale");
    await expect(load(nodeId)).resolves.toEqual(row);
    const replacement = { relayHandle: "replacement", sendGrant: "replacement-grant" };
    await expect(publish(replacement)).resolves.toBe("registered");
    await expect(publish()).resolves.toBe("relay_registration_stale");
    await expect(load(nodeId)).resolves.toMatchObject(replacement);
    await reject();
    await expect(publish(replacement)).resolves.toBe("relay_registration_stale");
    await expect(publish()).resolves.toBe("relay_registration_stale");
  });

  it("recognizes a fresh rejection of a stored enrollment before the first reconnect", async () => {
    const { reject, publish } = await pairedRelay(true);
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    await expect(publish()).resolves.toBe("relay_registration_stale");
  });

  it("scopes rejection from a batch-loaded relay row to its own paired phone", async () => {
    const one = await pairedRelay(false, "phone-a");
    const two = await pairedRelay(false, "phone-b");
    const rows = await loadApnsRegistrations([one.nodeId, two.nodeId]);
    const registration = rows[0]?.registration;
    if (!registration || registration.transport !== "relay" || !registration.relayOrigin) {
      throw new Error("expected relay registration");
    }
    const result = { ok: false, status: 410, reason: "Unregistered" };
    mockApnsRelayFetch(result);
    await expect(
      sendApnsAlert({
        nodeId: one.nodeId,
        registration,
        relayConfig: { baseUrl: registration.relayOrigin, timeoutMs: 1000 },
        title: "Test",
        body: "Test",
      }),
    ).resolves.toMatchObject(result);
    await expect(one.publish()).resolves.toBe("relay_renew_once");
    await expect(two.publish()).resolves.toBe("registered");
    await expect(one.publish()).resolves.toBe("relay_registration_stale");
  });

  it.each(["viewed", "aborted"] as const)(
    "separates completion eligibility from destination evidence after dispatch: %s",
    async (change) => {
      const { nodeId, publish, push } = await pairedRelay();
      const registration = await load(nodeId);
      if (registration?.transport !== "relay" || !registration.relayOrigin) {
        throw new Error("expected stored relay registration");
      }
      const entered = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const fetchRelay = vi.fn(() => {
        entered.resolve();
        return response.promise;
      });
      vi.stubGlobal("fetch", fetchRelay);
      let viewed = false;
      const controller = new AbortController();
      const completion = sendApnsAgentFinished({
        registration,
        nodeId,
        gatewayDeviceId: mockApnsRelayIdentity().deviceId,
        relayConfig: { baseUrl: registration.relayOrigin, timeoutMs: 10_000 },
        title: "Agent finished",
        body: "Completion",
        sessionId: "test",
        signal: controller.signal,
        isCurrent: async () => !viewed,
      });
      await entered.promise;
      if (change === "viewed") {
        viewed = true;
      } else {
        controller.abort(new Error("transport cancelled"));
      }
      const rejection = { ok: false, status: 410, reason: "Unregistered" };
      response.resolve(Response.json(rejection));
      await expect(completion).rejects.toThrow(
        change === "viewed" ? "APNs send invalidated" : "transport cancelled",
      );
      expect(fetchRelay).toHaveBeenCalledOnce();
      await expect(load(nodeId)).resolves.toEqual(registration);
      if (change === "aborted") {
        await expect(publish()).resolves.toBe("registered");
        return;
      }
      await expect(publish()).resolves.toBe("relay_renew_once");
      await expect(publish()).resolves.toBe("relay_registration_stale");
      await expect(push()).resolves.toMatchObject(rejection);
      expect(fetchRelay).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      change: "identical enrollment",
      relayHandle: relayParams.relayHandle,
      sendGrant: relayParams.sendGrant,
      identical: true,
    },
    {
      change: "different handle, same grant",
      relayHandle: "new-handle",
      sendGrant: relayParams.sendGrant,
      identical: false,
    },
    {
      change: "same handle, different grant",
      relayHandle: relayParams.relayHandle,
      sendGrant: "new-grant",
      identical: false,
    },
  ])(
    "settles an in-flight relay rejection after republication: $change",
    async ({ relayHandle, sendGrant, identical }) => {
      const { nodeId, publish, push } = await pairedRelay();
      const original = await load(nodeId);
      if (original?.transport !== "relay") {
        throw new Error("expected stored relay registration");
      }
      const entered = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const send = vi.fn(() => {
        entered.resolve();
        return response.promise;
      });
      vi.stubGlobal("fetch", send);
      const pending = push();
      await entered.promise;
      const enrollment = { relayHandle, sendGrant };
      await expect(publish(enrollment)).resolves.toBe("registered");
      const refreshed = await load(nodeId);
      if (refreshed?.transport !== "relay") {
        throw new Error("expected republished relay registration");
      }
      expect(refreshed.updatedAtMs).toBeGreaterThan(original.updatedAtMs);
      expect(refreshed).toEqual({ ...original, ...enrollment, updatedAtMs: refreshed.updatedAtMs });
      const rejection = { ok: false, status: 410, reason: "Unregistered" };
      response.resolve(Response.json(rejection));
      await expect(pending).resolves.toMatchObject(rejection);
      expect(send).toHaveBeenCalledOnce();
      await expect(load(nodeId)).resolves.toEqual(refreshed);
      if (identical) {
        await expect(publish(enrollment)).resolves.toBe("relay_renew_once");
        await expect(publish(enrollment)).resolves.toBe("relay_registration_stale");
        await expect(load(nodeId)).resolves.toEqual(refreshed);
      } else {
        await expect(publish(enrollment)).resolves.toBe("registered");
        await expect(load(nodeId)).resolves.toMatchObject(enrollment);
        const healthy = mockApnsRelayFetch({ ok: true, status: 200 });
        await expect(push()).resolves.toMatchObject({ ok: true, status: 200 });
        expect(healthy).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(["unchanged pairing", "new pairing", "new account"] as const)(
    "reconciles spent relay renewal after the native worker stops without a later mutation: %s",
    async (change) => {
      const { nodeId, publish, reject } = await pairedRelay();
      await reject();
      await expect(publish()).resolves.toBe("relay_renew_once");

      const { admission } = captureOpenClawStateWorkerContext({ env: databaseEnv() });
      const retired = captureDevicePairingPublication(admission);
      const stopped = Promise.withResolvers<void>();
      retired.beginMutation().finish(false, stopped.promise);
      stopped.resolve();
      await stopped.promise;
      expect(retired.isCurrent()).toBe(false);
      expect(retired.readDevice(nodeId)).toBeUndefined();
      expect(findPublishedNodePairingLifetime(nodeId)).toBeUndefined();
      expect(peekPublishedNodePairingLifetime(nodeId)).toBeUndefined();
      expect(() => getPublishedPairedDeviceBinding(nodeId)).toThrow(/current worker publication/);

      if (change === "unchanged pairing") {
        await expect(publish()).resolves.toBe("relay_registration_stale");
        await expect(publish()).resolves.toBe("relay_registration_stale");
      } else {
        const next =
          change === "new account"
            ? pairDevice(nodeId, "a", "new-profile")
            : pairDevice(nodeId, "b");
        await expect(publish({}, next)).resolves.toBe("registered");
        await reject();
        await expect(publish({}, next)).resolves.toBe("relay_renew_once");
      }
      expect(retired.readDevice(nodeId)).toBeUndefined();
    },
  );

  it("keeps spent renewal local to its live database when both databases have the same pairing", async () => {
    const first = await pairedRelay();
    await first.reject();
    await expect(first.publish()).resolves.toBe("relay_renew_once");

    const original = baseDir;
    baseDir = await tempDirs.make("openclaw-push-other-store-");
    const second = await pairedRelay();
    await second.reject();
    await expect(second.publish()).resolves.toBe("relay_renew_once");

    baseDir = original;
    vi.stubEnv("OPENCLAW_STATE_DIR", original);
    await expect(first.publish()).resolves.toBe("relay_registration_stale");
  });

  it("starts a fresh relay lifetime after confirmed removal and re-addition of identical pairing material", async () => {
    const { nodeId, publish, reject } = await pairedRelay();
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    const material = structuredClone(loadDevicePairingStoreState(baseDir).pairedByDeviceId[nodeId]);
    const prior = findPublishedNodePairingLifetime(nodeId);
    expect(prior).toBeDefined();

    await expect(removePairedDevice(nodeId, baseDir)).resolves.toEqual({ deviceId: nodeId });
    expect(getPublishedPairedDeviceBinding(nodeId)).toBeNull();
    expect(peekPublishedNodePairingLifetime(nodeId)).toBeUndefined();
    expect(findPublishedNodePairingLifetime(nodeId)).toBeUndefined();

    pairDevice(nodeId, "a");
    expect(loadDevicePairingStoreState(baseDir).pairedByDeviceId[nodeId]).toEqual(material);
    await expect(publish()).resolves.toBe("registered");
    const current = findPublishedNodePairingLifetime(nodeId);
    expect(current).toBeDefined();
    expect(current).not.toBe(prior);
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    await expect(publish()).resolves.toBe("relay_registration_stale");
  });

  it.each(["identity", "generation"] as const)(
    "does not transfer the spent relay offer when only the binding %s changes",
    async (part) => {
      const { nodeId, publish, reject } = await pairedRelay();
      await reject();
      await expect(publish()).resolves.toBe("relay_renew_once");
      const before = getPublishedPairedDeviceBinding(nodeId);
      const state = structuredClone(loadDevicePairingStoreState(baseDir));
      const device = state.pairedByDeviceId[nodeId];
      if (!before?.generation || !device?.nodeSurface || !device.tokens?.node) {
        throw new Error("expected paired node with an active binding");
      }
      if (part === "identity") {
        device.tokens.node.rotatedAtMs = 400;
      } else {
        device.nodeSurface.approvedAtMs++;
      }
      persistDevicePairingStoreState(state, baseDir, "paired");
      const current = await captureNodePairingGeneration(nodeId);
      if (!current) {
        throw new Error("expected updated node generation");
      }
      const after = getPublishedPairedDeviceBinding(nodeId);
      const same = part === "identity" ? "generation" : "identity";
      expect(after?.[same]).toBe(before[same]);
      expect(after?.[part]).not.toBe(before[part]);
      await expect(publish({}, current.key)).resolves.toBe("registered");
      await reject();
      await expect(publish({}, current.key)).resolves.toBe("relay_renew_once");
    },
  );

  it("does not transfer a relay rejection across account or pairing replacement", async () => {
    const { nodeId, publish, reject } = await pairedRelay();
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    pairDevice(nodeId, "a", "new-profile");
    await expect(publish()).resolves.toBe("registered");
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    const next = pairDevice(nodeId, "b", "new-profile");
    await expect(publish()).resolves.toBe("pairing-changed");
    await expect(publish({}, next)).resolves.toBe("registered");
  });

  it("refuses all four rejected destinations, including the intermediate third handle", async () => {
    const { publish, reject } = await pairedRelay();
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    for (const relayHandle of ["first-replacement", "middle", "latest"]) {
      await expect(publish({ relayHandle })).resolves.toBe("registered");
      await reject();
      await expect(publish({ relayHandle })).resolves.toBe("relay_registration_stale");
    }
    await expect(publish({ relayHandle: "middle" })).resolves.toBe("relay_registration_stale");
    for (const relayHandle of [relayParams.relayHandle, "first-replacement", "latest"]) {
      await expect(publish({ relayHandle })).resolves.toBe("relay_registration_stale");
    }
    await expect(publish({ relayHandle: "fresh" })).resolves.toBe("registered");
  });

  it("evicts the oldest of four subsequent destinations without unpinning the original or rearming renewal", async () => {
    const { publish, reject } = await pairedRelay();
    await reject();
    await expect(publish()).resolves.toBe("relay_renew_once");
    for (const relayHandle of ["b", "c", "d", "e", "f"]) {
      await expect(publish({ relayHandle })).resolves.toBe("registered");
      await reject();
      await expect(publish({ relayHandle })).resolves.toBe("relay_registration_stale");
    }
    for (const relayHandle of [relayParams.relayHandle, "c", "d", "e", "f"]) {
      await expect(publish({ relayHandle })).resolves.toBe("relay_registration_stale");
    }
    await expect(publish({ relayHandle: "genuinely-new" })).resolves.toBe("registered");
    await expect(publish({ relayHandle: "b" })).resolves.toBe("registered");
    await reject();
    await expect(publish({ relayHandle: "b" })).resolves.toBe("relay_registration_stale");
    await expect(publish()).resolves.toBe("relay_registration_stale");
  });

  it("returns the first real 410 and avoids repeated relay calls for stale wakes and alerts", async () => {
    const { nodeId, publish, push } = await pairedRelay(false, "wake-history-phone");
    const cfg = {
      gateway: { push: { apns: { relay: { baseUrl: "https://relay.example.test" } } } },
    };
    const rejection = { ok: false, status: 410, reason: "Unregistered" };
    const first = mockApnsRelayFetch({ ...rejection, apnsId: "first-response" });
    await expect(push()).resolves.toMatchObject({ ...rejection, apnsId: "first-response" });
    expect(first).toHaveBeenCalledOnce();

    const network = mockApnsRelayFetch({ ok: true, status: 200, apnsId: "new-response" });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(maybeWakeNodeWithApns(nodeId, { cfg, force: true })).resolves.toMatchObject({
        path: "send-error",
        apnsStatus: 410,
        apnsReason: "Unregistered",
      });
      await expect(push()).resolves.toMatchObject({ ...rejection, apnsId: undefined });
    }
    await expect(maybeSendNodeWakeNudge(nodeId, { cfg })).resolves.toMatchObject({
      sent: false,
      reason: "apns-not-ok",
      apnsStatus: 410,
      apnsReason: "Unregistered",
    });
    expect(network).not.toHaveBeenCalled();
    await expect(publish()).resolves.toBe("relay_renew_once");
    await expect(publish({ relayHandle: "healthy-rotation" })).resolves.toBe("registered");
    await expect(push()).resolves.toMatchObject({ ok: true, status: 200, apnsId: "new-response" });
    expect(network).toHaveBeenCalledOnce();
  });

  it.each(["environment", "config"])(
    "does not replay a cached 410 on another configured relay (%s) for a legacy row without an origin",
    async (source) => {
      const { publish, reject, push, configureRelay } = await pairedRelay();
      const selectRelay = (url: string) =>
        source === "config" ? configureRelay(url) : vi.stubEnv("OPENCLAW_APNS_RELAY_BASE_URL", url);
      selectRelay("https://one.example.test");
      await expect(publish({ relayOrigin: undefined })).resolves.toBe("registered");
      await reject();
      await expect(publish({ relayOrigin: undefined })).resolves.toBe("relay_renew_once");
      const network = mockApnsRelayFetch({ ok: true, status: 200 });
      await expect(push()).resolves.toMatchObject({
        ok: false,
        status: 410,
        reason: "Unregistered",
      });
      expect(network).not.toHaveBeenCalled();
      selectRelay("https://two.example.test");
      await expect(push()).resolves.toMatchObject({ ok: true, status: 200 });
      expect(network).toHaveBeenCalledOnce();
      await expect(publish({ relayOrigin: undefined })).resolves.toBe("registered");
      selectRelay("https://one.example.test");
      await expect(publish({ relayOrigin: undefined })).resolves.toBe("relay_registration_stale");
    },
  );

  it("round-trips direct and sandbox relay fields including relay origin", async () => {
    const relay = await registerRelay({
      environment: "sandbox",
      relayOrigin: "https://ios-push-relay-sandbox.openclaw.ai/",
      tokenDebugSuffix: " abcd-1234 ",
    });

    await expect(load("ios-node-relay")).resolves.toEqual({
      ...relay,
      relayOrigin: "https://ios-push-relay-sandbox.openclaw.ai",
      tokenDebugSuffix: "abcd1234",
    });
  });

  it("clears transport-specific columns when a node changes registration transport", async () => {
    await registerDirect({ nodeId: "ios-node-switch" });
    await registerRelay({ nodeId: "ios-node-switch" });
    const direct = await registerDirect({ nodeId: "ios-node-switch", environment: "production" });
    if (direct.transport !== "direct") {
      throw new Error("expected direct APNs registration");
    }

    expect(queryRegistration("apns_registrations", "ios-node-switch")).toMatchObject({
      transport: "direct",
      token: direct.token,
      relay_handle: null,
      send_grant: null,
      installation_id: null,
      relay_origin: null,
      distribution: null,
      token_debug_suffix: null,
    });
  });

  it("uses monotonic versions so stale compare-and-delete cannot remove a replacement", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-11T00:00:00Z"));
    const stale = await registerDirect();
    const fresh = await registerDirect();
    await expect(
      fs.access(path.join(baseDir, "push", "apns-registrations.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    expect(fresh.updatedAtMs).toBe(stale.updatedAtMs + 1);
    await expect(clearRegistration(stale)).resolves.toBe(false);
    await expect(load()).resolves.toEqual(fresh);
    await expect(clearRegistration(fresh)).resolves.toBe(true);
    expect(queryRegistration("apns_registration_tombstones")).toMatchObject({
      node_id: "ios-node-1",
      deleted_at_ms: fresh.updatedAtMs + 1,
    });

    const replacement = await registerDirect();
    expect(replacement.updatedAtMs).toBe(fresh.updatedAtMs + 2);
    expect(queryRegistration("apns_registration_tombstones")).toBeUndefined();
    await expect(clearRegistration(fresh)).resolves.toBe(false);
    await expect(load()).resolves.toEqual(replacement);
  });

  it("rejects a stale registration after the expected pairing generation is removed", async () => {
    const nodeId = "ios-node-generation-guard";
    const generation = pairDevice(nodeId, "a");

    await registerDirect({ nodeId, expectedPairingGeneration: generation });
    persistDevicePairingStoreState({ pendingById: {}, pairedByDeviceId: {} }, baseDir, "paired", {
      clearApnsNodeIds: [nodeId],
    });
    await expect(load(nodeId)).resolves.toBeNull();

    const replacementGeneration = pairDevice(nodeId, "b");
    const replacement = await registerDirect({
      nodeId,
      token: "DCBA4321DCBA4321DCBA4321DCBA4321",
      expectedPairingGeneration: replacementGeneration,
    });
    await expect(load(nodeId)).resolves.toEqual(replacement);

    const admitCandidate = vi.fn();
    await expect(
      registerDirect({
        nodeId,
        token: "ABCD1234ABCD1234ABCD1234ABCD1234",
        expectedPairingGeneration: generation,
        admitCandidate,
      }),
    ).rejects.toBeInstanceOf(ApnsRegistrationPairingChangedError);
    expect(admitCandidate).not.toHaveBeenCalled();
    await expect(load(nodeId)).resolves.toEqual(replacement);
  });

  it.each(["transaction", "commit"] as const)(
    "keeps the prior APNs owner when the connection changes before worker %s admission",
    async (stage) => {
      const previous = await registerDirect({ nodeId: "ios-lease" });
      let connectionCurrent = true;
      let reachedStage = false;
      const admission = probe.admission(workerAdmission, (request, grant, admit) => {
        if (request.stage === stage) {
          reachedStage = true;
          connectionCurrent = false;
        }
        admit(request, grant);
      });
      try {
        await expect(
          registerDirect({
            nodeId: "ios-lease",
            token: "DCBA4321DCBA4321DCBA4321DCBA4321",
            assertCurrent: () => {
              if (!connectionCurrent) {
                throw new ApnsRegistrationPairingChangedError();
              }
            },
          }),
        ).rejects.toBeInstanceOf(ApnsRegistrationPairingChangedError);
        expect(reachedStage).toBe(true);
        await expect(load("ios-lease")).resolves.toEqual(previous);
      } finally {
        admission.mockRestore();
      }
    },
  );

  it("rejects invalid direct and relay inputs", async () => {
    const oversized = "x".repeat(257);

    await expect(registerDirect({ token: "not-a-token" })).rejects.toThrow("invalid APNs token");
    await expect(registerDirect({ nodeId: "n".repeat(257) })).rejects.toThrow("nodeId required");
    await expect(registerDirect({ topic: "a".repeat(256) })).rejects.toThrow("topic required");
    await expect(registerRelay({ environment: "staging" })).rejects.toThrow(
      "relay registrations must use valid APNs environment",
    );
    await expect(registerRelay({ relayHandle: oversized })).rejects.toThrow("relayHandle too long");
  });
});

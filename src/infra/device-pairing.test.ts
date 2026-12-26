import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import {
  getCanonicalUserPreferences,
  getUserPreferenceValues,
  setCanonicalUserPreferences,
} from "../state/user-preferences.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { overbroadBootstrapProfile } from "./device-bootstrap-profile.test-support.js";
import { issueDeviceBootstrapToken, verifyDeviceBootstrapToken } from "./device-bootstrap.js";
import { approveBootstrapDevicePairing, approveDevicePairing } from "./device-pairing-approval.js";
import {
  requireValue,
  requestPairing as requestPairingInStateDir,
  mutatePairedDevice,
} from "./device-pairing-fixtures.test-support.js";
import { withDevicePairingLock } from "./device-pairing-lock.js";
import { updatePairedNodeBins, updatePairedNodeSessionHost } from "./device-pairing-node-facts.js";
import { approveNodePairing, requestNodePairing } from "./device-pairing-node.js";
import {
  loadDevicePairingStoreState,
  persistDeviceBootstrapTokenRecords,
  persistDevicePairingStoreState,
} from "./device-pairing-store.js";
import {
  ensureDeviceToken,
  revokeDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
} from "./device-pairing-tokens.js";
import {
  executeDevicePairingMutation,
  onDevicePairingPreferenceChanges,
} from "./device-pairing-worker.js";
import {
  getPairedDevice,
  hasPairedCardRenderer,
  listEffectivePairedDeviceRoles,
  listDevicePairing,
  pruneSupersededSilentPairedDevices,
  removePairedDevice,
  requestDevicePairing,
  resolveNodePairingGeneration,
  updatePairedDeviceMetadata,
  updatePairedDevicePresence,
} from "./device-pairing.js";
import { loadApnsRegistration, registerApnsRegistration } from "./push-apns.js";

function requestPairing(request: Partial<Parameters<typeof requestDevicePairing>[0]>) {
  return requestPairingInStateDir(request, baseDir);
}

function requestBootstrap(patch: Partial<Parameters<typeof requestDevicePairing>[0]> = {}) {
  return requestPairing({ role: "node", roles: ["node"], scopes: [], silent: true, ...patch });
}

type RotateDeviceTokenResult = Awaited<ReturnType<typeof rotateDeviceToken>>;

function requestOperator(scopes: string[]) {
  return requestPairing({ role: "operator", scopes });
}

const nodeIdentity = { deviceId: "node-1", publicKey: "public-key-node-1", role: "node" };
const browserIdentity = {
  deviceId: "browser-device-1",
  publicKey: "public-key-browser-1",
  clientId: "openclaw-control-ui",
  clientMode: "webchat",
};

async function pairDevice(
  scopes: string[],
  identity: Partial<Parameters<typeof requestDevicePairing>[0]> = {},
) {
  const { request } = await requestPairing({ role: "operator", scopes, ...identity });
  await approveRequest(request, scopes);
}

function approveRequest(request: { requestId: string }, callerScopes: string[]) {
  return approveDevicePairing(request.requestId, { callerScopes }, baseDir);
}

function approveBootstrap(
  request: { requestId: string },
  profile = PAIRING_SETUP_BOOTSTRAP_PROFILE,
  options: Parameters<typeof approveBootstrapDevicePairing>[2] = {},
) {
  return approveBootstrapDevicePairing(request.requestId, profile, options, baseDir);
}

async function pairNodeSurface(commands: string[]) {
  await pairDevice([], nodeIdentity);
  const pending = await requestNodePairing(
    { nodeId: "node-1", platform: "darwin", commands },
    baseDir,
  );
  await approveNodePairing(
    pending.request.requestId,
    { callerScopes: ["operator.pairing", "operator.admin"] },
    baseDir,
  );
  return requireValue(
    resolveNodePairingGeneration(await getPairedDevice("node-1", baseDir)),
    "expected node generation",
  );
}

function registerPush(nodeId: string) {
  return registerApnsRegistration({
    nodeId,
    transport: "direct",
    token: "ABCD1234ABCD1234ABCD1234ABCD1234",
    topic: "ai.openclaw.ios",
    environment: "sandbox",
    baseDir,
  });
}

async function setupOperatorToken(scopes: string[]) {
  await pairDevice(scopes);
  const paired = await getPairedDevice("device-1", baseDir);
  return requireToken(paired?.tokens?.operator?.token);
}

function verifyOperatorToken(token: string, scopes: string[]) {
  return verifyDeviceToken({ deviceId: "device-1", role: "operator", token, scopes, baseDir });
}

function requireToken(token: string | undefined): string {
  expect(token).toBeTypeOf("string");
  return requireValue(token, "expected device token");
}

function requireRotatedEntry(result: RotateDeviceTokenResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected rotated token entry, got ${result.reason}`);
  }
  return result.entry;
}

async function setOperatorScopes(baseDir: string, scopes: string[]) {
  await mutatePairedDevice(baseDir, "device-1", (device) => {
    const operatorToken = requireValue(device.tokens?.operator, "expected paired operator token");
    operatorToken.scopes = scopes;
  });
}

function mutatePendingRequest(
  baseDir: string,
  requestId: string,
  mutate: (pending: { ts: number; refreshedAtMs?: number; scopes?: string[] }) => void,
) {
  const state = loadDevicePairingStoreState(baseDir);
  const pending = requireValue(state.pendingById[requestId], "expected pending pairing request");
  mutate(pending);
  persistDevicePairingStoreState(state, baseDir, "pending");
}

const suiteRootTracker = createSuiteTempRootTracker({ prefix: "openclaw-device-pairing-" });
let baseDir = "";

describe("device pairing tokens", () => {
  beforeAll(async () => {
    baseDir = await suiteRootTracker.setup();
  });

  beforeEach(async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", baseDir);
    await withDevicePairingLock(async () => {});
    persistDevicePairingStoreState({ pendingById: {}, pairedByDeviceId: {} }, baseDir, "both");
    persistDeviceBootstrapTokenRecords({}, baseDir);
  });

  afterAll(async () => {
    await closeStateDatabaseForTest();
    await suiteRootTracker.cleanup();
  });

  test("re-requests keep one pending request alive past the pending TTL without churning requestIds", async () => {
    const request = () => requestOperator(["operator.read"]);
    const first = await request();
    expect(first.created).toBe(true);
    const refreshed = await request();
    expect(refreshed.created).toBe(false);

    const createdTs = Date.now() - 60 * 60 * 1000;
    mutatePendingRequest(baseDir, first.request.requestId, (pending) => {
      expect(pending.refreshedAtMs).toBeGreaterThanOrEqual(pending.ts);
      pending.ts = createdTs;
    });

    const third = await request();
    expect(third.created).toBe(false);
    expect(third.request.requestId).toBe(first.request.requestId);
    expect(third.request.ts).toBe(createdTs);
    expect("refreshedAtMs" in third.request).toBe(false);

    mutatePendingRequest(baseDir, first.request.requestId, (pending) => {
      pending.refreshedAtMs = createdTs;
    });
    expect((await listDevicePairing(baseDir)).pending).toHaveLength(0);
  });

  test("supersedes pending requests when requested roles/scopes change", async () => {
    const first = await requestPairing({ role: "node", scopes: [], silent: false });
    const second = await requestPairing({
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      silent: true,
    });

    expect(second.created).toBe(true);
    expect(second.request.requestId).not.toBe(first.request.requestId);
    expect(second.superseded).toEqual([
      { requestId: first.request.requestId, deviceId: "device-1" },
    ]);
    expect(second.request).toMatchObject({
      role: "operator",
      silent: false,
      roles: expect.arrayContaining(["node", "operator"]),
      scopes: expect.arrayContaining(["operator.read", "operator.write"]),
    });

    const list = await listDevicePairing(baseDir);
    expect(list.pending).toHaveLength(1);
    expect(list.pending[0]?.requestId).toBe(second.request.requestId);

    await approveRequest(second.request, ["operator.read", "operator.write"]);
    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired).toMatchObject({
      roles: expect.arrayContaining(["node", "operator"]),
      scopes: expect.arrayContaining(["operator.read", "operator.write"]),
    });
  });

  test("does not widen a down-scoped operator token when approving a scope upgrade", async () => {
    await pairDevice(["operator.read", "operator.write"]);
    await setOperatorScopes(baseDir, ["operator.read"]);
    const upgrade = await requestOperator(["operator.talk.secrets"]);

    await approveRequest(upgrade.request, [
      "operator.read",
      "operator.talk.secrets",
      "operator.write",
    ]);

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired).toMatchObject({
      approvedScopes: ["operator.read", "operator.write", "operator.talk.secrets"],
      tokens: { operator: { scopes: ["operator.read", "operator.talk.secrets"] } },
    });
  });

  test("rejects operator scopes requested only for a node role", async () => {
    const { request } = await requestPairing({ roles: ["node"], scopes: ["operator.read"] });
    await expect(approveRequest(request, ["operator.read"])).resolves.toEqual({
      status: "forbidden",
      reason: "scope-outside-requested-roles",
      scope: "operator.read",
    });
    await expect(getPairedDevice("device-1", baseDir)).resolves.toBeNull();
  });

  test("preserves existing non-operator scopes during operator-only mixed-role repairs", async () => {
    const initial = await requestPairing({ role: "node", scopes: ["node.exec"] });
    await approveDevicePairing(initial.request.requestId, baseDir);

    const repair = await requestPairing({ roles: ["node", "operator"], scopes: ["operator.read"] });
    await approveRequest(repair.request, ["operator.read"]);

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.tokens?.node?.scopes).toEqual(["node.exec"]);
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.read"]);
    await expect(
      verifyDeviceToken({
        deviceId: "device-1",
        token: requireToken(paired?.tokens?.node?.token),
        role: "node",
        scopes: ["node.exec"],
        baseDir,
      }),
    ).resolves.toEqual({ ok: true });
  });

  test("rejects bootstrap token replay before pending scope escalation can be approved", async () => {
    const issued = await issueDeviceBootstrapToken({
      baseDir,
      roles: ["operator"],
      scopes: ["operator.approvals", "operator.read", "operator.write"],
    });

    const params = {
      token: issued.token,
      deviceId: "device-1",
      publicKey: "public-key-1",
      role: "operator",
      baseDir,
    };
    await expect(
      verifyDeviceBootstrapToken({
        ...params,
        scopes: ["operator.read"],
      }),
    ).resolves.toEqual({ ok: true });

    const first = await requestOperator(["operator.read"]);

    await expect(
      verifyDeviceBootstrapToken({
        ...params,
        scopes: ["operator.write", "operator.approvals"],
      }),
    ).resolves.toEqual({ ok: false, reason: "bootstrap_token_invalid" });

    const pending = await listDevicePairing(baseDir);
    expect(pending.pending).toHaveLength(1);
    expect(pending.pending[0]?.scopes).toEqual(["operator.read"]);

    await approveRequest(first.request, ["operator.read"]);
    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.scopes).toEqual(["operator.read"]);
    expect(paired?.approvedScopes).toEqual(["operator.read"]);
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.read"]);
  });

  test("fails closed for operator approvals when caller scopes are omitted", async () => {
    const { request } = await requestOperator(["operator.admin"]);

    await expect(approveDevicePairing(request.requestId, baseDir)).resolves.toEqual({
      status: "forbidden",
      reason: "caller-scopes-required",
      scope: "operator.admin",
    });

    const approved = await approveRequest(request, ["operator.admin"]);
    expect(approved).toMatchObject({ status: "approved", requestId: request.requestId });
  });

  test("metadata refresh cannot change authority and repair preserves owner metadata", async () => {
    await pairDevice([], nodeIdentity);
    const before = await getPairedDevice("node-1", baseDir);
    const metadata = {
      displayName: "renamed-node",
      operatorLabel: "Kitchen Mac",
      platform: "iOS 26.5.0",
      lastSeenAtMs: 4321,
      lastSeenReason: "bg_app_refresh",
    };

    await updatePairedDeviceMetadata(
      "node-1",
      {
        ...metadata,
        role: "operator",
        roles: ["operator"],
        scopes: ["operator.admin"],
        approvedScopes: ["operator.admin"],
        tokens: {},
        publicKey: "attacker-key",
      } as unknown as Parameters<typeof updatePairedDeviceMetadata>[1],
      baseDir,
    );

    expect(await getPairedDevice("node-1", baseDir)).toEqual({ ...before, ...metadata });
    const repair = await requestPairing({
      ...nodeIdentity,
      scopes: [],
      displayName: "fresh-client-name",
    });
    await approveRequest(repair.request, []);
    expect(await getPairedDevice("node-1", baseDir)).toMatchObject({
      operatorLabel: metadata.operatorLabel,
      lastSeenAtMs: metadata.lastSeenAtMs,
      lastSeenReason: metadata.lastSeenReason,
      displayName: "fresh-client-name",
    });
  });

  test("stale node presence cannot update a replacement pairing generation", async () => {
    const original = await pairNodeSurface(["system.run"]);
    await expect(updatePairedNodeBins("node-1", ["retired-bin"], original, baseDir)).resolves.toBe(
      true,
    );
    await expect(
      updatePairedNodeSessionHost({
        nodeId: "node-1",
        sessionHost: true,
        expectedPairingGeneration: original,
        isConnectionCurrent: () => true,
        baseDir,
      }),
    ).resolves.toBe(true);

    const rotated = await rotateDeviceToken({
      deviceId: "node-1",
      role: "node",
      scopes: [],
      baseDir,
    });
    expect(rotated.ok).toBe(true);
    const replacement = resolveNodePairingGeneration(await getPairedDevice("node-1", baseDir));
    expect(replacement?.key).not.toBe(original.key);

    await expect(
      updatePairedDevicePresence(
        "node-1",
        { lastSeenAtMs: 4321, lastSeenReason: "bg_app_refresh" },
        original,
        baseDir,
      ),
    ).resolves.toBe(false);
    const paired = await getPairedDevice("node-1", baseDir);
    expect(paired?.nodeSurface?.bins).toBeUndefined();
    expect(paired?.nodeSurface?.sessionHost).toBeUndefined();
    expect(paired?.lastSeenAtMs).toBeUndefined();
    expect(paired?.lastSeenReason).toBeUndefined();
  });

  test("requires authority for inherited scopes before approving a scopeless repair", async () => {
    await pairDevice(["operator.admin"]);
    const before = await getPairedDevice("device-1", baseDir);

    const repair = await requestPairing({ role: "operator" });

    await expect(approveRequest(repair.request, ["operator.pairing"])).resolves.toEqual({
      status: "forbidden",
      reason: "caller-missing-scope",
      scope: "operator.admin",
    });

    const after = await getPairedDevice("device-1", baseDir);
    expect(after?.tokens?.operator?.token).toEqual(before?.tokens?.operator?.token);
    expect(after?.tokens?.operator?.scopes).toEqual([
      "operator.admin",
      "operator.read",
      "operator.write",
    ]);
    await expect(approveRequest(repair.request, ["operator.admin"])).resolves.toMatchObject({
      status: "approved",
    });
    const approved = await getPairedDevice("device-1", baseDir);
    expect(approved?.scopes).toEqual(["operator.admin"]);
    expect(approved?.approvedScopes).toEqual(["operator.admin"]);
    expect(approved?.tokens?.operator?.scopes).toEqual([
      "operator.admin",
      "operator.read",
      "operator.write",
    ]);
  });

  test.each([
    {
      name: "scope escalation",
      scopes: ["operator.read"],
      request: { role: "operator", scopes: ["operator.admin"] },
      expected: { ok: false, reason: "scope-outside-approved-baseline" },
    },
    {
      name: "caller scope ceiling",
      scopes: ["operator.admin"],
      request: { role: "operator", callerScopes: ["operator.pairing"] },
      expected: { ok: false, reason: "caller-missing-scope", scope: "operator.admin" },
    },
    {
      name: "unapproved role",
      scopes: ["operator.pairing"],
      request: { role: "node" },
      expected: { ok: false, reason: "unknown-device-or-role" },
    },
  ])(
    "rejects rotation for $name without changing the paired device",
    async ({ scopes, request, expected }) => {
      await pairDevice(scopes);
      const before = await getPairedDevice("device-1", baseDir);
      await expect(
        rotateDeviceToken({ deviceId: "device-1", ...request, baseDir }),
      ).resolves.toEqual(expected);
      expect(await getPairedDevice("device-1", baseDir)).toEqual(before);
    },
  );

  test("revokes effective roles only when the caller holds the token scopes", async () => {
    await pairDevice(["operator.admin"]);
    const before = await getPairedDevice("device-1", baseDir);

    const revoked = await revokeDeviceToken({
      deviceId: "device-1",
      role: "operator",
      callerScopes: ["operator.pairing"],
      baseDir,
    });
    expect(revoked).toEqual({ ok: false, reason: "caller-missing-scope", scope: "operator.admin" });

    const after = await getPairedDevice("device-1", baseDir);
    expect(after?.tokens?.operator?.token).toEqual(before?.tokens?.operator?.token);
    expect(after?.tokens?.operator?.revokedAtMs).toBeUndefined();
    await expect(
      revokeDeviceToken({
        deviceId: "device-1",
        role: "operator",
        callerScopes: ["operator.admin"],
        baseDir,
      }),
    ).resolves.toMatchObject({
      ok: true,
      entry: { role: "operator", revokedAtMs: expect.any(Number) },
    });
    const paired = requireValue(
      await getPairedDevice("device-1", baseDir),
      "expected revoked device",
    );
    expect(paired.tokens?.operator?.revokedAtMs).toBeTypeOf("number");
    expect(paired.roles).toContain("operator");
    expect(listEffectivePairedDeviceRoles(paired)).toEqual([]);
  });

  test("binds shared-auth browser tokens to their issuing generation through upgrades and rotation", async () => {
    await pairDevice(["operator.read"], browserIdentity);
    const params = { deviceId: "browser-device-1", role: "operator" };
    const verify = (token: string, generation: string, scopes = ["operator.read"]) =>
      verifyDeviceToken({
        ...params,
        token,
        scopes,
        requiredSharedGatewaySessionGeneration: generation,
      });
    const legacy = await getPairedDevice(params.deviceId, baseDir);
    const legacyToken = requireToken(legacy?.tokens?.operator?.token);
    await expect(verify(legacyToken, "old-generation")).resolves.toEqual({
      ok: false,
      reason: "legacy-browser-token",
    });

    const oldIssuer = { kind: "shared-gateway-auth", generation: "old-generation" } as const;
    const oldIssued = await ensureDeviceToken({
      ...params,
      scopes: ["operator.read"],
      issuer: oldIssuer,
    });
    const oldToken = requireToken(oldIssued?.token);
    expect(oldToken).not.toBe(legacyToken);
    await expect(verify(oldToken, "old-generation")).resolves.toEqual({
      ok: true,
      issuer: oldIssuer,
    });
    await expect(verify(oldToken, "new-generation")).resolves.toEqual({
      ok: false,
      reason: "issuer-generation-stale",
    });

    const issuer = { kind: "shared-gateway-auth", generation: "new-generation" } as const;
    const newIssued = await ensureDeviceToken({ ...params, scopes: ["operator.read"], issuer });
    const newToken = requireToken(newIssued?.token);
    expect(newToken).not.toBe(oldToken);
    await expect(verify(newToken, "new-generation")).resolves.toEqual({ ok: true, issuer });

    const upgrade = await requestPairing({
      ...browserIdentity,
      role: "operator",
      scopes: ["operator.admin"],
    });
    await expect(approveRequest(upgrade.request, ["operator.admin"])).resolves.toMatchObject({
      status: "approved",
    });
    const upgraded = await getPairedDevice(params.deviceId, baseDir);
    const upgradedToken = requireToken(upgraded?.tokens?.operator?.token);
    await expect(verify(upgradedToken, "new-generation", ["operator.admin"])).resolves.toEqual({
      ok: true,
      issuer,
    });

    const rotated = requireRotatedEntry(
      await rotateDeviceToken({ ...params, scopes: ["operator.read"] }),
    );
    expect(rotated.scopes).toEqual(["operator.read"]);
    expect((await getPairedDevice(params.deviceId, baseDir))?.approvedScopes).toEqual([
      "operator.read",
      "operator.admin",
    ]);
    await expect(verify(rotated.token, "new-generation")).resolves.toEqual({ ok: true, issuer });
  });

  test("replaces an outdated personal token that did not come from a trusted proxy", async () => {
    await pairDevice(["operator.read"], browserIdentity);
    const signIn = (generation: string) =>
      ensureDeviceToken({
        deviceId: "browser-device-1",
        role: "operator",
        scopes: ["operator.read"],
        person: {
          profileId: "person-1",
          deviceScopes: ["operator.read"],
          authPolicy: { generation, grantGeneration: "", authMethod: "tailscale" },
        },
      });
    const issued = requireValue(await signIn("old"), "personal token");
    const replaced = requireValue(await signIn("new"), "replacement token");
    expect(replaced.token).not.toBe(issued.token);
  });

  test("keeps ambiguous legacy device tokens valid across shared gateway auth rotation", async () => {
    const token = await setupOperatorToken(["operator.read"]);
    const params = { deviceId: "device-1", role: "operator", scopes: ["operator.read"] };
    const verify = (bearer: string) =>
      verifyDeviceToken({
        ...params,
        token: bearer,
        requiredSharedGatewaySessionGeneration: "new-generation",
      });
    await expect(verify(token)).resolves.toEqual({ ok: true });
    const issuer = { kind: "shared-gateway-auth", generation: "new-generation" } as const;
    const issued = await ensureDeviceToken({ ...params, issuer });
    expect(issued?.token).not.toBe(token);
    await expect(verify(requireToken(issued?.token))).resolves.toEqual({ ok: true, issuer });
    const unbound = await ensureDeviceToken(params);
    expect(unbound?.token).not.toBe(issued?.token);
    expect(unbound?.issuer).toBeUndefined();
    await expect(verify(requireToken(unbound?.token))).resolves.toEqual({ ok: true });
  });

  test("normalizes legacy node token scopes back to [] on re-approval", async () => {
    await pairDevice([], nodeIdentity);
    await mutatePairedDevice(baseDir, "node-1", (device) => {
      const nodeToken = requireValue(device.tokens?.node, "expected paired node token");
      nodeToken.scopes = ["operator.read"];
    });

    const repair = await requestPairing(nodeIdentity);
    await approveRequest(repair.request, []);

    const paired = await getPairedDevice("node-1", baseDir);
    expect(paired?.scopes).toStrictEqual([]);
    expect(paired?.approvedScopes).toStrictEqual([]);
    expect(paired?.tokens?.node?.scopes).toStrictEqual([]);
  });

  test("bootstrap pairing treats missing persisted scopes as an empty grant", async () => {
    const { request } = await requestBootstrap({ role: "operator", roles: ["operator"] });
    mutatePendingRequest(baseDir, request.requestId, (pending) => {
      delete pending.scopes;
    });

    await approveBootstrap(request);

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.approvedScopes).toStrictEqual([]);
    expect(paired?.tokens?.operator?.scopes).toStrictEqual([]);
  });

  test("bootstrap approval access metadata initializes paired device last-seen fields", async () => {
    const { request } = await requestBootstrap({ displayName: "pending", remoteIp: "127.0.0.1" });
    const firstSeenAtMs = Date.now();

    await approveBootstrap(request, PAIRING_SETUP_BOOTSTRAP_PROFILE, {
      accessMetadata: {
        displayName: "connected",
        remoteIp: "10.0.0.2",
        lastSeenAtMs: firstSeenAtMs,
        lastSeenReason: "connect",
      },
    });

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired).toMatchObject({
      displayName: "connected",
      remoteIp: "10.0.0.2",
      lastSeenAtMs: firstSeenAtMs,
      lastSeenReason: "connect",
    });
  });

  test("bootstrap node approval preserves existing operator token scopes", async () => {
    await pairDevice(["operator.admin"]);
    const before = await getPairedDevice("device-1", baseDir);
    const operatorToken = requireToken(before?.tokens?.operator?.token);

    const { request } = await requestBootstrap();

    await approveBootstrap(request);

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.approvedScopes).toEqual(["operator.admin"]);
    expect(paired?.tokens?.operator?.token).toBe(operatorToken);
    expect(paired?.tokens?.node?.scopes).toStrictEqual([]);
    await expect(verifyOperatorToken(operatorToken, ["operator.read"])).resolves.toEqual({
      ok: true,
    });
  });

  test("bootstrap pairing bounds approved baseline to handoff scopes", async () => {
    const { request } = await requestBootstrap({
      roles: ["node", "operator"],
      scopes: ["node.exec", "operator.approvals", "operator.read", "operator.write"],
    });

    await approveBootstrap(request, overbroadBootstrapProfile());

    const paired = await getPairedDevice("device-1", baseDir);
    const granted = ["operator.approvals", "operator.read", "operator.write"];
    expect(paired?.approvedScopes).toEqual(granted);
    expect(paired?.tokens?.operator?.scopes).toEqual(granted);
    expect(paired?.tokens?.node?.scopes).toStrictEqual([]);
    await expect(
      ensureDeviceToken({
        deviceId: "device-1",
        role: "operator",
        scopes: ["operator.admin"],
      }),
    ).resolves.toBeNull();
    expect(await getPairedDevice("device-1", baseDir)).toEqual(paired);
  });

  test("bootstrap repair removes stale privileges from a legacy approval baseline", async () => {
    const profile = {
      roles: ["node", "operator"],
      scopes: ["operator.approvals", "operator.read", "operator.write"],
    };
    const first = await requestBootstrap(profile);
    await approveBootstrap(first.request, profile);
    await mutatePairedDevice(baseDir, "device-1", (device) => {
      device.approvedScopes = ["operator.admin"];
      device.scopes = ["operator.admin"];
    });

    const repair = await requestBootstrap({ ...profile, publicKey: "rotated-public-key" });
    await expect(approveBootstrap(repair.request, profile)).resolves.toMatchObject({
      status: "approved",
    });

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.approvedScopes).toEqual(profile.scopes);
    await expect(
      ensureDeviceToken({
        deviceId: "device-1",
        role: "operator",
        scopes: ["operator.admin"],
      }),
    ).resolves.toBeNull();
  });

  test("rejects persisted tokens whose scopes exceed the approved scope baseline", async () => {
    const token = await setupOperatorToken(["operator.read"]);
    await setOperatorScopes(baseDir, ["operator.admin"]);
    await expect(verifyOperatorToken(token, ["operator.admin"])).resolves.toEqual({
      ok: false,
      reason: "scope-mismatch",
    });
  });

  test.each([
    ["verification", { ok: false, reason: "scope-mismatch" }],
    ["ensure", null],
    ["rotation", { ok: false, reason: "missing-approved-scope-baseline" }],
  ] as const)(
    "fails closed without an approval baseline during %s",
    async (operation, expected) => {
      const token = await setupOperatorToken(["operator.admin"]);
      await mutatePairedDevice(baseDir, "device-1", (device) => {
        delete device.approvedScopes;
        delete device.scopes;
      });
      const params = {
        deviceId: "device-1",
        role: "operator",
        scopes: ["operator.admin"],
      };
      const result =
        operation === "verification"
          ? await verifyDeviceToken({ ...params, token })
          : operation === "ensure"
            ? await ensureDeviceToken(params)
            : await rotateDeviceToken(params);
      expect(result).toEqual(expected);
    },
  );

  test("treats multibyte same-length token input as mismatch without throwing", async () => {
    const token = await setupOperatorToken(["operator.read"]);
    const multibyteToken = "é".repeat(token.length);
    expect(Buffer.from(multibyteToken).length).not.toBe(Buffer.from(token).length);

    await expect(verifyOperatorToken(multibyteToken, ["operator.read"])).resolves.toEqual({
      ok: false,
      reason: "token-mismatch",
    });
  });

  test.each(["owner", "bootstrap"] as const)(
    "clears APNs only when a $approval reapproval changes installation identity",
    async (approval) => {
      await pairNodeSurface(["system.run", "system.which"]);
      await registerPush("node-1");
      const approve = (request: { requestId: string }) =>
        approval === "owner" ? approveRequest(request, []) : approveBootstrap(request);

      const sameInstallationRepair = await requestPairing({ ...nodeIdentity, scopes: [] });
      await expect(approve(sameInstallationRepair.request)).resolves.toMatchObject({
        status: "approved",
        nodePairingGenerationChanged: true,
      });
      expect(
        (await listDevicePairing(baseDir)).pending.map((request) => request.requestId),
      ).not.toContain(sameInstallationRepair.request.requestId);
      await expect(loadApnsRegistration("node-1", baseDir)).resolves.toMatchObject({
        token: "abcd1234abcd1234abcd1234abcd1234",
      });

      const previousGeneration = requireValue(
        resolveNodePairingGeneration(await getPairedDevice("node-1", baseDir)),
        "expected node generation",
      );
      await expect(
        updatePairedNodeBins("node-1", ["retired-bin"], previousGeneration, baseDir),
      ).resolves.toBe(true);
      const replacementRepair = await requestPairing({
        ...nodeIdentity,
        publicKey: "public-key-node-1-replacement",
        scopes: [],
      });
      await expect(approve(replacementRepair.request)).resolves.toMatchObject({
        status: "approved",
        nodePairingGenerationChanged: true,
      });
      expect(
        (await listDevicePairing(baseDir)).pending.map((request) => request.requestId),
      ).not.toContain(replacementRepair.request.requestId);
      await expect(loadApnsRegistration("node-1", baseDir)).resolves.toBeNull();
      const paired = await getPairedDevice("node-1", baseDir);
      expect(resolveNodePairingGeneration(paired)?.key).not.toBe(previousGeneration.key);
      expect(paired?.nodeSurface?.commands).toEqual(["system.run", "system.which"]);
      expect(paired?.nodeSurface?.bins).toBeUndefined();
    },
  );

  test("removal clears the device, repair, APNs registration, and renderer cache", async () => {
    await pairDevice(["operator.read"]);
    await updatePairedDeviceMetadata(
      "device-1",
      { clientId: "openclaw-control-ui", clientMode: "webchat" },
      baseDir,
    );
    await registerPush("device-1");

    const staleRepair = await requestPairing({
      publicKey: "public-key-1-rotated",
      role: "operator",
      scopes: ["operator.read"],
    });
    const otherPending = await requestPairing({
      deviceId: "device-2",
      publicKey: "public-key-2",
      role: "node",
      scopes: [],
    });

    await expect(hasPairedCardRenderer(baseDir)).resolves.toBe(true);
    await expect(removePairedDevice("device-1", baseDir)).resolves.toEqual({
      deviceId: "device-1",
    });
    await expect(hasPairedCardRenderer(baseDir)).resolves.toBe(false);

    const pending = (await listDevicePairing(baseDir)).pending;
    expect(pending.map((entry) => entry.requestId)).not.toContain(staleRepair.request.requestId);
    expect(pending.map((entry) => entry.requestId)).toContain(otherPending.request.requestId);
    await expect(approveRequest(staleRepair.request, ["operator.read"])).resolves.toBeNull();
    await expect(getPairedDevice("device-1", baseDir)).resolves.toBeNull();
    await expect(loadApnsRegistration("device-1", baseDir)).resolves.toBeNull();
    await expect(removePairedDevice("device-1", baseDir)).resolves.toBeNull();
  });

  test("device deletion, node-role removal, and silent pruning reset new-session preferences to local", async () => {
    const stateOptions = { env: { ...process.env, OPENCLAW_STATE_DIR: baseDir } };
    const profileId = ensureProfileForEmail("alice@example.test", stateOptions).id;
    await pairDevice([], { deviceId: "deleted-mac", publicKey: "pk-deleted", role: "node" });
    await pairDevice(["operator.read"], {
      deviceId: "mixed-mac",
      publicKey: "pk-mixed",
      role: "operator",
      roles: ["operator", "node"],
    });
    await pairDevice(["operator.read"], {
      deviceId: "mixed-keep-operator",
      publicKey: "pk-mixed-op",
      role: "operator",
      roles: ["operator", "node"],
    });
    for (const deviceId of ["silent-old", "silent-new"]) {
      const req = await requestPairing({
        deviceId,
        publicKey: `pk-${deviceId}`,
        role: "node",
        silent: true,
        displayName: "Silent Runner",
        platform: "darwin",
        clientId: "openclaw-node",
        clientMode: "node",
      });
      await approveDevicePairing(
        req.request.requestId,
        { callerScopes: [], approvedVia: "silent" },
        baseDir,
      );
    }

    await expect(
      setCanonicalUserPreferences(
        profileId,
        {
          "new-session.v1:main": { where: { kind: "device", id: "deleted-mac" } },
          "new-session.v1:mixed": { where: { kind: "device", id: "mixed-mac" } },
          "new-session.v1:mixed-keep-operator": {
            where: { kind: "device", id: "mixed-keep-operator" },
          },
          "new-session.v1:silent": { where: { kind: "device", id: "silent-old" } },
        },
        stateOptions,
      ),
    ).resolves.toMatchObject({ ok: true });

    const beforeRead = await getUserPreferenceValues(
      [profileId],
      "new-session.v1:main",
      stateOptions,
    );
    expect(beforeRead.isCurrent()).toBe(true);

    const emitted: Array<Array<{ profileId: string; keys: string[] }>> = [];
    const unsubscribe = onDevicePairingPreferenceChanges((event) => {
      emitted.push(event.changes);
    });
    try {
      await expect(removePairedDevice("deleted-mac", baseDir)).resolves.toEqual({
        deviceId: "deleted-mac",
      });
      expect(beforeRead.isCurrent()).toBe(false);

      const removeRole = (deviceId: string, role: string) =>
        executeDevicePairingMutation(
          { type: "devicePairing.removeRole", input: { deviceId, role, nowMs: Date.now() } },
          { baseDir },
        );
      await expect(removeRole("mixed-mac", "operator")).resolves.toEqual({
        deviceId: "mixed-mac",
        role: "operator",
        removedDevice: false,
      });
      await expect(
        getCanonicalUserPreferences(profileId, ["new-session.v1:mixed"], stateOptions),
      ).resolves.toEqual({
        profileId,
        entries: { "new-session.v1:mixed": { where: { kind: "device", id: "mixed-mac" } } },
      });

      await expect(removeRole("mixed-keep-operator", "node")).resolves.toEqual({
        deviceId: "mixed-keep-operator",
        role: "node",
        removedDevice: false,
      });
      await expect(removeRole("mixed-mac", "node")).resolves.toEqual({
        deviceId: "mixed-mac",
        role: "node",
        removedDevice: true,
      });
      await expect(
        pruneSupersededSilentPairedDevices({
          deviceId: "silent-new",
          baseDir,
          nowMs: Date.now() + 120_000,
        }),
      ).resolves.toMatchObject([{ deviceId: "silent-old" }]);

      expect(emitted).toEqual([
        [{ profileId, keys: ["new-session.v1:main"] }],
        [{ profileId, keys: ["new-session.v1:mixed-keep-operator"] }],
        [{ profileId, keys: ["new-session.v1:mixed"] }],
        [{ profileId, keys: ["new-session.v1:silent"] }],
      ]);
    } finally {
      unsubscribe();
    }

    await expect(getCanonicalUserPreferences(profileId, undefined, stateOptions)).resolves.toEqual({
      profileId,
      entries: {
        "new-session.v1:main": { where: { kind: "local", keepLocal: true } },
        "new-session.v1:mixed": { where: { kind: "local", keepLocal: true } },
        "new-session.v1:mixed-keep-operator": { where: { kind: "local", keepLocal: true } },
        "new-session.v1:silent": { where: { kind: "local", keepLocal: true } },
      },
    });
  });
});

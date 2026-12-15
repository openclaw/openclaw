import { afterAll, assert, beforeAll, expect, it } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { approveBootstrapDevicePairing, approveDevicePairing } from "./device-pairing-approval.js";
import { withDevicePairingLock } from "./device-pairing-lock.js";
import {
  approveNodePairing,
  rejectNodePairing,
  requestNodePairing,
  renamePairedNode,
} from "./device-pairing-node.js";
import { deviceAuthTokenForWire } from "./device-pairing-token-utils.js";
import {
  ensureDeviceToken,
  revokeDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
} from "./device-pairing-tokens.js";
import {
  getPairedDevice,
  listDevicePairing,
  rejectDevicePairing,
  removePairedDevice,
  removePairedDeviceRole,
  requestDevicePairing,
  updatePairedDeviceMetadata,
} from "./device-pairing.js";

const roots = createSuiteTempRootTracker({ prefix: "openclaw-pairing-approval-policy-" });
const operator = { deviceId: "browser", role: "operator", scopes: ["operator.read"] };
const caller = { callerScopes: operator.scopes };
const profile = { roles: [operator.role], scopes: operator.scopes };
const requestOperator = (baseDir: string) =>
  requestDevicePairing({ ...operator, publicKey: "browser-key" }, baseDir);

async function withHeldPairingLock(work: (unlock: () => Promise<void>) => Promise<void>) {
  const gate = createEnteredGate();
  const holding = withDevicePairingLock(gate.wait);
  await gate.entered;
  const unlock = async () => {
    gate.release();
    await holding;
  };
  try {
    await work(unlock);
  } finally {
    await unlock();
  }
}

beforeAll(() => roots.setup());
afterAll(async () => {
  await closeStateDatabaseForTest();
  await roots.cleanup();
});

it.each(["owner", "bootstrap"] as const)("refuses stale %s approval", async (lane) => {
  const baseDir = await roots.make();
  const pending = await requestOperator(baseDir);
  let allowed = true;
  const options = { isApprovalCurrent: () => allowed };
  const approve = () =>
    lane === "bootstrap"
      ? approveBootstrapDevicePairing(pending.request.requestId, profile, options, baseDir)
      : approveDevicePairing(pending.request.requestId, { ...options, ...caller }, baseDir);
  await withHeldPairingLock(async (unlock) => {
    const approval = approve();
    allowed = false;
    await unlock();

    await expect(approval).resolves.toEqual({
      status: "forbidden",
      reason: "approval-policy-changed",
    });
    await expect(getPairedDevice("browser", baseDir)).resolves.toBeNull();
    expect((await listDevicePairing(baseDir)).pending.map((entry) => entry.requestId)).toEqual([
      pending.request.requestId,
    ]);

    allowed = true;
    await expect(approve()).resolves.toMatchObject({ status: "approved" });
  });
});

const owner = { profileId: "person-alice", deviceId: "phone", publicKey: "phone-key" };
const callerScopes = ["operator.read", "operator.write"];

async function requestNode(
  baseDir: string,
  overrides: Partial<Parameters<typeof requestDevicePairing>[0]> = {},
) {
  return requestDevicePairing(
    {
      deviceId: owner.deviceId,
      publicKey: owner.publicKey,
      role: "node",
      scopes: [],
      ...overrides,
    },
    baseDir,
  );
}

it("retains node ownership through reuse, rotation and reapproval, but not key replacement", async () => {
  const baseDir = await roots.make();
  const person = { profileId: owner.profileId };
  const node = { deviceId: owner.deviceId, role: "node", scopes: [] };
  const pending = await requestNode(baseDir);
  const approved = await approveDevicePairing(
    pending.request.requestId,
    { callerScopes, personalNode: owner },
    baseDir,
  );
  expect(approved).toMatchObject({
    status: "approved",
    device: { roles: ["node"], tokens: { node: { scopes: [] } } },
  });
  await closeStateDatabaseForTest();
  const stored = (await getPairedDevice(node.deviceId, baseDir))?.tokens?.node;
  assert(stored);
  expect(stored.person).toStrictEqual(person);
  expect(deviceAuthTokenForWire(stored)).toBe(stored.token);
  await expect(
    withEnvAsync({ OPENCLAW_STATE_DIR: baseDir }, () => ensureDeviceToken(node)),
  ).resolves.toEqual(stored);
  await expect(verifyDeviceToken({ ...node, token: stored.token, baseDir })).resolves.toStrictEqual(
    { ok: true },
  );

  const rotated = await rotateDeviceToken({ deviceId: node.deviceId, role: node.role, baseDir });
  assert(rotated.ok);
  expect(rotated.entry.scopes).toEqual([]);
  expect(rotated.entry.person).toStrictEqual(person);
  const next = await requestNode(baseDir);
  const reapproved = await approveDevicePairing(
    next.request.requestId,
    { callerScopes, personalNode: owner },
    baseDir,
  );
  assert(reapproved?.status === "approved");
  expect(reapproved.device.tokens?.node?.person).toStrictEqual(person);

  const replacement = await requestNode(baseDir, {
    publicKey: "replacement-key",
    role: "operator",
  });
  const replaced = await approveDevicePairing(
    replacement.request.requestId,
    { callerScopes: ["operator.admin"] },
    baseDir,
  );
  assert(replaced?.status === "approved" && replaced.device.tokens?.node);
  expect(replaced.device.tokens.node.person).toBeUndefined();
  expect((await listDevicePairing(baseDir)).pending).toEqual([]);
});

it.each([
  ["different device", { deviceId: "other-phone" }],
  ["different key", { publicKey: "other-key" }],
  ["operator role", { role: "operator", scopes: ["operator.admin"] }],
  ["extra role", { roles: ["node", "operator"] }],
  ["node scopes", { scopes: ["node.admin"] }],
])(
  "refuses personal approval for %s without consuming the exact request",
  async (_name, overrides) => {
    const baseDir = await roots.make();
    const pending = await requestNode(baseDir, overrides);
    expect(
      await approveDevicePairing(
        pending.request.requestId,
        { callerScopes, personalNode: owner },
        baseDir,
      ),
    ).toMatchObject({ status: "forbidden", reason: "personal-node-ownership-mismatch" });
    const list = await listDevicePairing(baseDir);
    expect(list.pending.map((request) => request.requestId)).toEqual([pending.request.requestId]);
    expect(list.paired).toEqual([]);
  },
);

it.each([
  ["another account with the same key", false, "person-bob", false],
  ["an existing shared node", true, owner.profileId, false],
  ["a revoked personal node", false, owner.profileId, true],
] as const)(
  "refuses self-service for %s without changing the device or consuming its request",
  async (_name, shared, profileId, revoked) => {
    const baseDir = await roots.make();
    const initial = await requestNode(baseDir);
    await approveDevicePairing(
      initial.request.requestId,
      shared ? { callerScopes: ["operator.admin"] } : { callerScopes, personalNode: owner },
      baseDir,
    );
    if (revoked) {
      expect(await revokeDeviceToken({ deviceId: "phone", role: "node", baseDir })).toMatchObject({
        ok: true,
      });
    }
    const before = await getPairedDevice("phone", baseDir);
    const pending = await requestNode(baseDir);
    expect(
      await approveDevicePairing(
        pending.request.requestId,
        { callerScopes, personalNode: { ...owner, profileId } },
        baseDir,
      ),
    ).toMatchObject({ status: "forbidden", reason: "personal-node-ownership-mismatch" });
    expect(await getPairedDevice("phone", baseDir)).toEqual(before);
    expect((await listDevicePairing(baseDir)).pending.map((request) => request.requestId)).toEqual([
      pending.request.requestId,
    ]);
  },
);

it("applies personal ownership to management of the device's operator token", async () => {
  const baseDir = await roots.make();
  const target = { baseDir, deviceId: owner.deviceId, role: "operator", callerScopes };
  const initial = await requestNode(baseDir, { role: "operator", scopes: callerScopes });
  assert(
    (await approveDevicePairing(initial.request.requestId, { callerScopes }, baseDir))?.status ===
      "approved",
  );
  const enrollment = await requestNode(baseDir);
  assert(
    (
      await approveDevicePairing(
        enrollment.request.requestId,
        { callerScopes, personalNode: owner },
        baseDir,
      )
    )?.status === "approved",
  );

  const before = await getPairedDevice(target.deviceId, baseDir);
  for (const permittedPersonalOwner of [null, "other-person"]) {
    const input = { ...target, permittedPersonalOwner };
    const denied = { ok: false, reason: "personal-node-owner-mismatch" };
    expect(await rotateDeviceToken(input)).toEqual(denied);
    expect(await revokeDeviceToken(input)).toEqual(denied);
  }
  expect(await getPairedDevice(target.deviceId, baseDir)).toEqual(before);
  const own = { ...target, permittedPersonalOwner: owner.profileId };
  expect(await rotateDeviceToken(own)).toMatchObject({ ok: true });
  expect(await revokeDeviceToken(own)).toMatchObject({ ok: true });
});

it("keeps out-of-reach device and pending node rows unchanged and allows their owner to manage them", async () => {
  const baseDir = await roots.make();
  const { deviceId } = owner;
  const initial = await requestNode(baseDir);
  assert(
    (await approveDevicePairing(initial.request.requestId, { personalNode: owner }, baseDir))
      ?.status === "approved",
  );
  const own = { permittedPersonalOwner: owner.profileId, baseDir };
  const other = { permittedPersonalOwner: "other-person", baseDir };
  const node = await requestNodePairing({ nodeId: deviceId, displayName: "Test phone" }, baseDir);
  const scopes = ["operator.pairing"];
  await expect(
    approveNodePairing(node.request.requestId, { ...other, callerScopes: scopes }, baseDir),
  ).resolves.toBeNull();
  await expect(rejectNodePairing(node.request.requestId, other)).resolves.toBeNull();
  await expect(
    approveNodePairing(node.request.requestId, { ...own, callerScopes: scopes }, baseDir),
  ).resolves.toMatchObject({ node: { nodeId: deviceId } });
  const upgrade = await requestNode(baseDir, { role: "operator", scopes: callerScopes });
  const before = await listDevicePairing(baseDir);
  await expect(rejectDevicePairing(upgrade.request.requestId, other)).resolves.toBeNull();
  await expect(renamePairedNode(deviceId, "Other", other)).resolves.toBeNull();
  await expect(
    updatePairedDeviceMetadata(deviceId, { operatorLabel: "Other" }, other),
  ).resolves.toBe(false);
  await expect(
    withEnvAsync({ OPENCLAW_STATE_DIR: baseDir }, () =>
      removePairedDeviceRole({ deviceId, permittedPersonalOwner: other.permittedPersonalOwner }),
    ),
  ).resolves.toBeNull();
  await expect(removePairedDevice(deviceId, other)).resolves.toBeNull();
  expect(await listDevicePairing(baseDir)).toEqual(before);
  await expect(rejectDevicePairing(upgrade.request.requestId, own)).resolves.toMatchObject({
    deviceId,
  });
  await expect(renamePairedNode(deviceId, "My phone", own)).resolves.toMatchObject({
    displayName: "My phone",
  });
  await expect(updatePairedDeviceMetadata(deviceId, { operatorLabel: "Home" }, own)).resolves.toBe(
    true,
  );
  await expect(removePairedDevice(deviceId, own)).resolves.toEqual({ deviceId });
});

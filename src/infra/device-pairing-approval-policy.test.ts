import { afterAll, beforeAll, expect, it } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { approveBootstrapDevicePairing, approveDevicePairing } from "./device-pairing-approval.js";
import { withDevicePairingLock } from "./device-pairing-lock.js";
import { revokeDeviceToken, rotateDeviceToken } from "./device-pairing-tokens.js";
import { getPairedDevice, listDevicePairing, requestDevicePairing } from "./device-pairing.js";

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

it("retains personal ownership across persistence, token rotation, and same-account reapproval", async () => {
  const baseDir = await roots.make();
  const pending = await requestNode(baseDir);
  const approved = await approveDevicePairing(
    pending.request.requestId,
    { callerScopes, personalNode: owner },
    baseDir,
  );
  expect(approved).toMatchObject({
    status: "approved",
    device: {
      roles: ["node"],
      tokens: { node: { scopes: [], personalOwnerProfileId: owner.profileId } },
    },
  });
  await closeStateDatabaseForTest();
  expect((await getPairedDevice("phone", baseDir))?.tokens?.node?.personalOwnerProfileId).toEqual(
    owner.profileId,
  );
  const rotated = await rotateDeviceToken({ deviceId: "phone", role: "node", baseDir });
  expect(rotated).toMatchObject({
    ok: true,
    entry: { scopes: [], personalOwnerProfileId: owner.profileId },
  });
  const next = await requestNode(baseDir);
  expect(
    await approveDevicePairing(
      next.request.requestId,
      { callerScopes, personalNode: owner },
      baseDir,
    ),
  ).toMatchObject({
    status: "approved",
    device: { tokens: { node: { personalOwnerProfileId: owner.profileId } } },
  });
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

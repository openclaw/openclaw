import { afterEach, expect, vi } from "vitest";
import {
  bytesToBase64url,
  decodeKit,
  deriveRootSigner,
  formatEd25519PublicKey,
  signStatement,
  type HybridIdentityMembershipBody,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { ephemeralMlDsa87, signedHybridIdentity } from "./hybrid-identity.test-support.js";
import { linkedClaw } from "./openclaw-id.test-support.js";

const it = stateTest("hybrid-identity-real-state-owner");
const admission = { connectionId: "owning-boundary-test", assertCurrent() {} };
afterEach(() => vi.unstubAllEnvs());
function physicalFloor() {
  const { db } = openOpenClawStateDatabase();
  return withEngineStoreAdmission(() =>
    db
      .prepare(
        "SELECT value_json, min_reader FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'",
      )
      .get(),
  );
}
function physicalIdentityRows(devicePub: string) {
  const { db } = openOpenClawStateDatabase();
  return withEngineStoreAdmission(() =>
    db
      .prepare(
        "SELECT namespace, value_json FROM plugin_state_entries WHERE plugin_id = 'core:openclaw-id' AND entry_key = ? ORDER BY namespace",
      )
      .all(`identity-key-set:${devicePub}`),
  );
}

it("atomically rolls back its fence, persists once, reopens and observes current-root recovery", async ({
  state,
}) => {
  state.applyEnv();
  vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "1");
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const claw = await linkedClaw(store);
  const devicePub = formatEd25519PublicKey(claw.device.publicKey);
  const ml = ephemeralMlDsa87();
  const input = {
    devicePub,
    mlDsaPublicKey: bytesToBase64url(ml.publicKey),
    operationId: "a".repeat(32),
  };
  const prepared = await claw.authority.prepareIdentityUpgrade(input, admission);
  expect(
    (await claw.authority.prepareIdentityUpgrade(input, admission)).body.target.plan_digest,
  ).toBe(prepared.body.target.plan_digest);
  const wire = await signedHybridIdentity({
    type: "MembershipChange",
    body: prepared.body,
    ed: claw.device,
    ml: ml.privateKey,
    mlPublicKey: ml.publicKey,
  });
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: 42 });
  const { db } = openOpenClawStateDatabase();
  withEngineStoreAdmission(() =>
    db.exec(
      "CREATE TRIGGER refuse_hybrid_identity_partition BEFORE INSERT ON plugin_state_entries WHEN NEW.plugin_id = 'core:openclaw-id' AND NEW.entry_key LIKE 'identity-key-set:%' BEGIN SELECT RAISE(ABORT, 'hybrid identity partition fault'); END;",
    ),
  );
  try {
    await expect(claw.authority.submit(wire, "local_operator", admission)).rejects.toThrow();
  } finally {
    withEngineStoreAdmission(() => db.exec("DROP TRIGGER refuse_hybrid_identity_partition"));
  }
  expect((await readStoredClaw())?.authority?.identity_key_sets).toBeUndefined();
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: 42 });
  expect(await claw.authority.submit(wire, "local_operator", admission)).toMatchObject({
    ok: true,
  });
  const bound = await readStoredClaw();
  expect(bound?.authority?.seq).toBe(2);
  expect(physicalIdentityRows(devicePub)).toEqual([
    {
      namespace: "@retained.claw",
      value_json: JSON.stringify(bound!.authority!.identity_key_sets![devicePub]),
    },
  ]);
  expect(bound?.authority?.owner_devices).toEqual(
    claw.authority.current()?.authority?.owner_devices,
  );
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: null });
  await closeOpenClawStateDatabaseAsync();
  const reopened = createOpenClawIdAuthority(store);
  await reopened.load();
  expect(
    await reopened.submit(wire, "local_operator", { ...admission, connectionId: "after-restart" }),
  ).toMatchObject({ ok: true, events: [] });
  expect(reopened.current()?.authority?.seq).toBe(2);

  const root = await deriveRootSigner(await decodeKit(claw.kit));
  const now = Math.floor(Date.now() / 1000);
  const cert = await signStatement("OwnerDeviceCert", { ...claw.cert.body, issued_at: now }, root);
  const recovery = await signStatement(
    "MembershipChange",
    { claw_id: claw.clawId, seq: 3, issued_at: now, target: { op: "add_owner_device", cert } },
    root,
  );
  expect(await reopened.submit(recovery, "local_operator", admission)).toMatchObject({ ok: true });
  const recovered = await readStoredClaw();
  expect(recovered?.authority?.seq).toBe(3);
  expect(physicalIdentityRows(devicePub)).toEqual([
    {
      namespace: "@retained.claw",
      value_json: JSON.stringify(recovered!.authority!.identity_key_sets![devicePub]),
    },
  ]);
  const status = await reopened.identityUpgradeStatus(devicePub, admission);
  expect(status.binding?.recovery).toMatchObject({
    binding_seq: 2,
    membership_seq: 3,
    store_id: status.storeId,
  });
  const floor: HybridIdentityMembershipBody = {
    claw_id: claw.clawId,
    seq: 4,
    issued_at: now,
    target: {
      ...prepared.body.target,
      op: "set_identity_floor",
      operation_id: "b".repeat(32),
      admission_digest: status.admissionDigest,
      recovery_source_digest: status.binding!.recovery!.source_digest,
    },
  };
  const floorWire = await signedHybridIdentity({
    type: "MembershipChange",
    body: floor,
    ed: claw.device,
    ml: ml.privateKey,
    mlPublicKey: ml.publicKey,
  });
  expect(await reopened.submit(floorWire, "local_operator", admission)).toMatchObject({ ok: true });
  await closeOpenClawStateDatabaseAsync();
  const current = createOpenClawIdAuthority(store);
  await current.load();
  expect(current.identityKeySet(devicePub)?.binding?.floor).toBe("ed25519-ml-dsa-87");
  expect(await current.submit(floorWire, "local_operator", admission)).toMatchObject({
    ok: true,
    events: [],
  });
  expect(current.current()?.binding).toEqual(bound?.binding);
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: null });
});

it("serializes competing owner writes and requires a reopened binding for recovery", async ({
  state,
}) => {
  state.applyEnv();
  vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "1");
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const claw = await linkedClaw(store);
  const devicePub = formatEd25519PublicKey(claw.device.publicKey);
  const ml = ephemeralMlDsa87();
  let currentAdmission = true;
  const liveAdmission = {
    connectionId: "competing-owner-writes",
    assertCurrent() {
      if (!currentAdmission) {
        throw new Error("owner connection retired");
      }
    },
  };
  const prepared = await claw.authority.prepareIdentityUpgrade(
    {
      devicePub,
      mlDsaPublicKey: bytesToBase64url(ml.publicKey),
      operationId: "c".repeat(32),
    },
    liveAdmission,
  );
  const wire = await signedHybridIdentity({
    type: "MembershipChange",
    body: prepared.body,
    ed: claw.device,
    ml: ml.privateKey,
    mlPublicKey: ml.publicKey,
  });
  currentAdmission = false;
  await expect(claw.authority.submit(wire, "local_operator", liveAdmission)).rejects.toThrow(
    "owner connection retired",
  );
  expect((await readStoredClaw())?.authority?.seq).toBe(1);
  expect((await readStoredClaw())?.authority?.identity_key_sets).toBeUndefined();
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: 42 });
  currentAdmission = true;

  const root = await deriveRootSigner(await decodeKit(claw.kit));
  const now = Math.floor(Date.now() / 1000);
  const cert = await signStatement("OwnerDeviceCert", { ...claw.cert.body, issued_at: now }, root);
  const recertify = (seq: number) =>
    signStatement(
      "MembershipChange",
      {
        claw_id: claw.clawId,
        seq,
        issued_at: now,
        target: { op: "add_owner_device", cert },
      },
      root,
    );
  const competing = await recertify(2);
  const [bound, conflict] = await Promise.all([
    claw.authority.submit(wire, "local_operator", liveAdmission),
    claw.authority.submit(competing, "local_operator", liveAdmission),
  ]);
  expect(bound).toMatchObject({ ok: true });
  expect(conflict).toMatchObject({ ok: false, code: "seq_conflict" });
  expect((await readStoredClaw())?.authority?.seq).toBe(2);
  expect(
    await claw.authority.submit(await recertify(3), "local_operator", liveAdmission),
  ).toMatchObject({ ok: true });
  expect(
    (await claw.authority.identityUpgradeStatus(devicePub, liveAdmission)).binding?.recovery,
  ).toBeUndefined();

  await closeOpenClawStateDatabaseAsync();
  const reopened = createOpenClawIdAuthority(store);
  await reopened.load();
  expect(await reopened.submit(await recertify(4), "local_operator", liveAdmission)).toMatchObject({
    ok: true,
  });
  const recovered = await reopened.identityUpgradeStatus(devicePub, liveAdmission);
  expect(recovered.binding?.recovery).toMatchObject({
    binding_seq: 2,
    membership_seq: 4,
    store_id: recovered.storeId,
    plan_digest: prepared.body.target.plan_digest,
  });
  expect(recovered.seq).toBe(4);
  expect(recovered.binding?.floor).toBe("legacy1");
});

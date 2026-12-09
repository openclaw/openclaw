import { afterEach, expect, vi } from "vitest";
import { bytesToBase64url, decodeKit, deriveRootSigner, formatEd25519PublicKey, signStatement, type Bridge87MembershipBody } from "../../../packages/openclaw-id-protocol/src/index.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { ephemeralMlDsa87, signedBridge87 } from "./bridge87.test-support.js";
import { linkedClaw } from "./openclaw-id.test-support.js";

const it = stateTest("bridge87-real-state-owner");
const admission = { connectionId: "owning-boundary-test", assertCurrent() {} };
afterEach(() => vi.unstubAllEnvs());
function physicalFloor() {
  const { db } = openOpenClawStateDatabase();
  return withEngineStoreAdmission(() => db.prepare("SELECT value_json, min_reader FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'").get());
}

it("atomically rolls back its fence, persists once, reopens and observes current-root recovery", async ({ state }) => {
  state.applyEnv(); vi.stubEnv("OPENCLAW_PQC_BRIDGE87_EVALUATION", "1");
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const claw = await linkedClaw(store);
  const devicePub = formatEd25519PublicKey(claw.device.publicKey);
  const ml = ephemeralMlDsa87();
  const input = { devicePub, mlDsaPublicKey: bytesToBase64url(ml.publicKey), operationId: "a".repeat(32) };
  const prepared = await claw.authority.prepareIdentityUpgrade(input, admission);
  expect((await claw.authority.prepareIdentityUpgrade(input, admission)).body.target.plan_digest).toBe(prepared.body.target.plan_digest);
  const wire = await signedBridge87({ type: "MembershipChange", body: prepared.body, ed: claw.device, ml: ml.privateKey, mlPublicKey: ml.publicKey });
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: 42 });
  const { db } = openOpenClawStateDatabase();
  withEngineStoreAdmission(() => db.exec("CREATE TRIGGER refuse_bridge_partition BEFORE INSERT ON plugin_state_entries WHEN NEW.plugin_id = 'core:openclaw-id' AND NEW.entry_key LIKE 'identity-key-set:%' BEGIN SELECT RAISE(ABORT, 'bridge partition fault'); END;"));
  try { await expect(claw.authority.submit(wire, "local_operator", admission)).rejects.toThrow(); }
  finally { withEngineStoreAdmission(() => db.exec("DROP TRIGGER refuse_bridge_partition")); }
  expect((await readStoredClaw())?.authority?.identity_key_sets).toBeUndefined();
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: 42 });
  expect(await claw.authority.submit(wire, "local_operator", admission)).toMatchObject({ ok: true });
  const bound = await readStoredClaw();
  expect(bound?.authority?.seq).toBe(2);
  expect(bound?.authority?.owner_devices).toEqual(claw.authority.current()?.authority?.owner_devices);
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: null });
  await closeOpenClawStateDatabaseAsync();
  const reopened = createOpenClawIdAuthority(store);
  await reopened.load();
  expect(await reopened.submit(wire, "local_operator", { ...admission, connectionId: "after-restart" })).toMatchObject({ ok: true, events: [] });
  expect(reopened.current()?.authority?.seq).toBe(2);

  const root = await deriveRootSigner(await decodeKit(claw.kit));
  const now = Math.floor(Date.now() / 1000);
  const cert = await signStatement("OwnerDeviceCert", { ...claw.cert.body, issued_at: now }, root);
  const recovery = await signStatement("MembershipChange", { claw_id: claw.clawId, seq: 3, issued_at: now, target: { op: "add_owner_device", cert } }, root);
  expect(await reopened.submit(recovery, "local_operator", admission)).toMatchObject({ ok: true });
  const status = await reopened.identityUpgradeStatus(devicePub, admission);
  expect(status.binding?.recovery).toMatchObject({ binding_seq: 2, membership_seq: 3, store_id: status.storeId });
  const floor: Bridge87MembershipBody = { claw_id: claw.clawId, seq: 4, issued_at: now, target: { ...prepared.body.target, op: "set_identity_floor", operation_id: "b".repeat(32), admission_digest: status.admissionDigest, recovery_source_digest: status.binding!.recovery!.source_digest } };
  const floorWire = await signedBridge87({ type: "MembershipChange", body: floor, ed: claw.device, ml: ml.privateKey, mlPublicKey: ml.publicKey });
  expect(await reopened.submit(floorWire, "local_operator", admission)).toMatchObject({ ok: true });
  await closeOpenClawStateDatabaseAsync();
  const current = createOpenClawIdAuthority(store); await current.load();
  expect(current.identityKeySet(devicePub)?.binding?.floor).toBe("bridge87");
  expect(await current.submit(floorWire, "local_operator", admission)).toMatchObject({ ok: true, events: [] });
  expect(current.current()?.binding).toEqual(bound?.binding);
  expect(physicalFloor()).toMatchObject({ value_json: "43", min_reader: null });
});

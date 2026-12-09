// Invoked only by the separately admitted isolated supervisor, after the genuine unchanged
// issuer/Discovery/relay baseline. Each phase observes the real Gateway and durable store.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  bridge87Signers, bytesToBase64url, decodeKit, deriveRootSigner, ed25519SignerFromSeed,
  formatEd25519PublicKey, OWNER_CAPABILITIES, ROOT_EPOCH, signBridge87Envelope, signStatement,
  type Bridge87IdentityKeySet, type Bridge87MembershipBody, type Bridge87Signer,
} from "../packages/openclaw-id-protocol/src/index.js";
import { GATEWAY_CLIENT_NAMES, GATEWAY_CLIENT_MODES } from "../packages/gateway-protocol/src/client-info.js";
import { ConnectErrorDetailCodes, readConnectErrorDetailCode } from "../packages/gateway-protocol/src/connect-error-details.js";
import { createGatewayBridge87DeviceAuth } from "../src/gateway/bridge87-device-auth.js";
import { GatewayClient, isGatewayProtocolResponseError } from "../src/gateway/client.js";

type Plan = {
  authorized: boolean; candidateSourceCommit: string; sourceGraphReceiptSha256: string;
  resourceAdmissionSha256: string; installedGraphReceiptSha256: string;
  phases: string[]; baselinePath: string; syntheticRoot: string; outputRoot: string;
};
type Status = { clawId: string; rootPub: string; seq: number; storeId: string; admissionDigest: string; binding: Bridge87IdentityKeySet | null };
const phase = process.argv[2];
assert(phase && ["inventory", "bind", "recover-floor", "verify-floor", "verify-compatible-rollback"].includes(phase));
const planPath = process.argv[3]; assert(planPath);
const plan = JSON.parse(await fs.readFile(planPath, "utf8")) as Plan;
assert.equal(plan.authorized, true); assert(plan.phases.includes(phase));
assert.match(plan.candidateSourceCommit, /^[0-9a-f]{40}$/);
for (const value of [plan.sourceGraphReceiptSha256, plan.resourceAdmissionSha256, plan.installedGraphReceiptSha256]) { assert.match(value, /^[0-9a-f]{64}$/); }
assert.equal(plan.syntheticRoot, "/work/state/synthetic");
assert.equal(plan.outputRoot, "/work/state/bridge87-evaluation");
assert.equal(plan.baselinePath, "/work/state/unchanged-baseline.json");
const baseline = JSON.parse(await fs.readFile(plan.baselinePath, "utf8"));
assert.equal(baseline.sourceHead, "e1baa96644ed3a77cdac3a67c3b1bda8df070935");
for (const flag of ["genuineIssuer", "genuineDiscoveryRegistration", "genuineRelayTunnel", "genuineGatewayRpc"]) { assert.equal(baseline[flag], true); }
const url = "ws://127.0.0.1:18789";
const token = (await fs.readFile(path.join(plan.syntheticRoot, "gateway-a-token"), "utf8")).trim();
const seed = await fs.readFile(path.join(plan.syntheticRoot, "owner-device.seed"));
assert.equal(seed.length, 32);
const ed = await ed25519SignerFromSeed(seed);
const devicePub = formatEd25519PublicKey(ed.publicKey);
const edKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), type: "pkcs8", format: "der" });
const identity = { deviceId: createHash("sha256").update(ed.publicKey).digest("hex"), publicKeyPem: createPublicKey(edKey).export({ type: "spki", format: "pem" }).toString(), privateKeyPem: edKey.export({ type: "pkcs8", format: "pem" }).toString() };
await fs.mkdir(plan.outputRoot, { recursive: true, mode: 0o700 });
const recordPath = path.join(plan.outputRoot, "binding.json");
const keyPath = path.join(plan.outputRoot, "synthetic-ml-dsa-87.pkcs8");
const providers = (ml: ReturnType<typeof createPrivateKey>) => ({ ed25519: (message: Uint8Array<ArrayBuffer>) => ed.sign(message), "ml-dsa-87": async (message: Uint8Array<ArrayBuffer>) => sign(null, message, ml) });
const writeObservation = async (value: Record<string, unknown>) => fs.writeFile(path.join(plan.outputRoot, `${phase}.json`), JSON.stringify({ candidateSourceCommit: plan.candidateSourceCommit, phase, ...value }, null, 2) + "\n", { mode: 0o600, flag: "wx" });

async function connect(bridge?: { signers: Bridge87Signer[]; privateKey: ReturnType<typeof createPrivateKey>; wrongHost?: boolean }): Promise<GatewayClient> {
  let resolve!: () => void; let reject!: (reason: unknown) => void;
  const ready = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  const client = new GatewayClient({ url, token, deviceIdentity: identity, sharedStateMode: "read-only", clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT, mode: GATEWAY_CLIENT_MODES.BACKEND, role: "operator", scopes: ["operator.admin"], requestTimeoutMs: 30000,
    ...(bridge ? { bridge87DeviceAuth: createGatewayBridge87DeviceAuth({ clawId: baseline.clawId, host: bridge.wrongHost ? "redirected.invalid" : new URL(url).host, signers: bridge.signers, providers: providers(bridge.privateKey) }) } : {}),
    onHelloOk: () => resolve(), onConnectError: (error) => reject(error), onClose: (_code, reason) => reject(new Error(reason)),
  });
  client.start();
  try { await Promise.race([ready, new Promise<never>((_, no) => { const timer = setTimeout(() => no(new Error("bounded Gateway connect timeout")), 30000); timer.unref(); })]); return client; }
  catch (error) { await client.stopAndWait(); throw error; }
}
const rpc = <T>(client: GatewayClient, action: string, input: Record<string, unknown> = {}) => client.request<T>("openclawId.authority", { action, ...input }, { timeoutMs: 30000 });
const status = (client: GatewayClient) => rpc<Status>(client, "identity_upgrade_status", { devicePub });
const assertIdentity = (current: Status) => { assert.equal(current.clawId, baseline.clawId); assert.equal(current.rootPub, baseline.rootPub); assert.match(current.storeId, /^[0-9a-f]{96}$/); };

async function requireIdentityRefusal(bridge?: Parameters<typeof connect>[0]) {
  let unexpected: GatewayClient;
  try {
    unexpected = await connect(bridge);
  } catch (error) {
    // A timeout, disconnect, unavailable Gateway or local signing error proves nothing
    // about the server's identity floor. Require its correlated protocol response.
    assert(isGatewayProtocolResponseError(error), "expected a Gateway response rejection");
    assert.equal(error.code, "INVALID_REQUEST");
    assert.equal(readConnectErrorDetailCode(error.details), ConnectErrorDetailCodes.DEVICE_AUTH_SIGNATURE_INVALID);
    return { code: error.code, detailCode: readConnectErrorDetailCode(error.details) };
  }
  await unexpected.stopAndWait();
  assert.fail("Gateway accepted an identity proof that should be refused");
}

if (phase === "inventory") {
  const client = await connect();
  try { const current = await status(client); assertIdentity(current); assert.equal(current.binding, null); await writeObservation({ current, existingDeviceId: identity.deviceId, baselineObserved: true, stagedCasesComplete: false }); }
  finally { await client.stopAndWait(); }
} else if (phase === "bind") {
  // This creates one explicitly admitted isolated test key. Every later phase requires it.
  const ml = generateKeyPairSync("ml-dsa-87");
  const mlPublic = new Uint8Array(ml.publicKey.export({ type: "spki", format: "der" }).subarray(-2592));
  await fs.writeFile(keyPath, ml.privateKey.export({ type: "pkcs8", format: "der" }), { mode: 0o600, flag: "wx" });
  const client = await connect();
  try {
    const before = await status(client); assertIdentity(before); assert.equal(before.binding, null);
    const input = { devicePub, mlDsaPublicKey: bytesToBase64url(mlPublic), operationId: randomBytes(16).toString("hex") };
    const prepared = await rpc<{ signers: Bridge87Signer[]; body: Bridge87MembershipBody }>(client, "identity_upgrade_prepare", input);
    const again = await rpc<typeof prepared>(client, "identity_upgrade_prepare", input);
    assert.equal(again.body.target.plan_digest, prepared.body.target.plan_digest);
    assert.deepEqual(prepared.signers, await bridge87Signers(ed.publicKey, mlPublic));
    const wire = await signBridge87Envelope("MembershipChange", prepared.body, prepared.signers, providers(ml.privateKey));
    assert.equal((await rpc<{status:string}>(client, "identity_upgrade_commit", { statement: wire })).status, "applied");
    assert.equal((await rpc<{status:string}>(client, "identity_upgrade_commit", { statement: wire })).status, "applied");
    const after = await status(client); assertIdentity(after); assert.equal(after.seq, before.seq + 1); assert.equal(after.binding?.floor, "legacy1");
    await fs.writeFile(recordPath, JSON.stringify({ before, after, wire, signers: prepared.signers, devicePub, existingDeviceId: identity.deviceId, candidateSourceCommit: plan.candidateSourceCommit }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await writeObservation({ before, after, existingDeviceId: identity.deviceId, actualRpcCommit: true, idempotentReplay: true, stagedCasesComplete: false });
  } finally { await client.stopAndWait(); }
} else {
  const saved = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.equal(saved.devicePub, devicePub); assert.equal(saved.existingDeviceId, identity.deviceId);
  const ml = createPrivateKey({ key: await fs.readFile(keyPath), type: "pkcs8", format: "der" });
  assert.equal(ml.asymmetricKeyType, "ml-dsa-87");
  const bridge = { signers: saved.signers as Bridge87Signer[], privateKey: ml };
  if (phase === "recover-floor") {
    const client = await connect();
    try {
      const before = await status(client); assertIdentity(before); assert.equal(before.binding?.digest, saved.after.binding.digest); assert.equal(before.binding?.floor, "legacy1");
      assert.equal((await rpc<{status:string}>(client, "identity_upgrade_commit", { statement: saved.wire })).status, "applied");
      const root = await deriveRootSigner(await decodeKit((await fs.readFile(path.join(plan.syntheticRoot, "recovery-kit.txt"), "utf8")).trim()));
      assert.equal(formatEd25519PublicKey(root.publicKey), baseline.rootPub);
      const now = Math.floor(Date.now() / 1000);
      const cert = await signStatement("OwnerDeviceCert", { device_pub: devicePub, peer_keys: [baseline.ownerPeer], label: "PQC U04 isolated owner", scope: "owner", caps: [...OWNER_CAPABILITIES], issued_at: now, expires_at: null, root_epoch: ROOT_EPOCH }, root);
      const recovered = await signStatement("MembershipChange", { claw_id: baseline.clawId, seq: before.seq + 1, issued_at: now, target: { op: "add_owner_device", cert } }, root);
      assert.equal((await rpc<{status:string}>(client, "identity_upgrade_recover", { statement: recovered })).status, "applied");
      const observed = await status(client); assertIdentity(observed); assert(observed.binding?.recovery); assert.equal(observed.binding.recovery.membership_seq, observed.seq); assert.equal(observed.binding.recovery.store_id, observed.storeId);
      const body: Bridge87MembershipBody = { claw_id: baseline.clawId, seq: observed.seq + 1, issued_at: now, target: { op: "set_identity_floor", operation_id: randomBytes(16).toString("hex"), root_pub: formatEd25519PublicKey(root.publicKey), device_pub: devicePub, plan_digest: observed.binding.plan_digest, store_id: observed.storeId, admission_digest: observed.admissionDigest, recovery_source_digest: observed.binding.recovery.source_digest } };
      const wire = await signBridge87Envelope("MembershipChange", body, bridge.signers, providers(ml));
      assert.equal((await rpc<{status:string}>(client, "identity_upgrade_floor", { statement: wire })).status, "applied");
      const upgraded = await connect(bridge);
      try {
        const after = await status(upgraded); assert.equal(after.binding?.floor, "bridge87"); assert.equal(after.seq, observed.seq + 1);
        await writeObservation({ before, recovery: observed, after, floorWire: wire, genuineCurrentRootRecovery: true, stagedCasesComplete: false });
      } finally { await upgraded.stopAndWait(); }
    } finally { await client.stopAndWait(); }
  } else {
    const legacyRefusal = await requireIdentityRefusal();
    const redirectedRefusal = await requireIdentityRefusal({ ...bridge, wrongHost: true });
    const client = await connect(bridge);
    try { const current = await status(client); assertIdentity(current); assert.equal(current.binding?.floor, "bridge87"); assert.equal(current.binding?.digest, saved.after.binding.digest); await writeObservation({ current, legacyRefusal, redirectedRefusal, genuineGatewayConnect: true, compatibleRuntimeRecovery: phase === "verify-compatible-rollback", stagedCasesComplete: false }); }
    finally { await client.stopAndWait(); }
  }
}

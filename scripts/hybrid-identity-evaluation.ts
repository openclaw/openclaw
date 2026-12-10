// Invoked only by the separately admitted isolated supervisor, after the genuine unchanged
// issuer/Discovery/relay baseline. Each phase observes the real Gateway and durable store.
import assert from "node:assert/strict";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  GATEWAY_CLIENT_NAMES,
  GATEWAY_CLIENT_MODES,
} from "../packages/gateway-protocol/src/client-info.js";
import {
  ConnectErrorDetailCodes,
  readConnectErrorDetailCode,
} from "../packages/gateway-protocol/src/connect-error-details.js";
import type { HelloOk } from "../packages/gateway-protocol/src/index.js";
import {
  hybridIdentitySigners,
  bytesToBase64url,
  canonicalize,
  decodeKit,
  deriveRootSigner,
  ed25519SignerFromSeed,
  fingerprint,
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateEd25519Signer,
  OWNER_CAPABILITIES,
  ROOT_EPOCH,
  signHybridIdentityEnvelope,
  signStatement,
  type HybridIdentityAlgorithm,
  type HybridIdentityKeySet,
  type HybridIdentityMembershipBody,
  type HybridIdentitySigner,
  type HybridIdentitySignature,
  type Ed25519PublicKey,
  type SignedStatement,
} from "../packages/openclaw-id-protocol/src/index.js";
import { GatewayClient, isGatewayProtocolResponseError } from "../src/gateway/client.js";
import { createGatewayHybridIdentityDeviceAuth } from "../src/gateway/hybrid-identity-device-auth.js";
import { openClientCredentialCustody } from "../src/infra/client-credential-store.js";
import { loadDeviceAuthToken, storeDeviceAuthToken } from "../src/infra/device-auth-store.js";
import { insertStoredDeviceIdentityIfAbsent } from "../src/infra/device-identity-store.js";
import {
  loadDeviceIdentityIfPresent,
  loadOrCreateDeviceIdentity,
} from "../src/infra/device-identity.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../src/infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../src/infra/sqlite-user-version.js";
import { repairInvalidCanonicalIdentity } from "../src/infra/state-migrations.device-identity-repair.js";
import { runHybridIdentityAccessLoss } from "./hybrid-identity-access-loss.js";

type Plan = {
  authorized: boolean;
  candidateSourceCommit: string;
  sourceGraphReceiptSha256: string;
  resourceAdmissionSha256: string;
  installedGraphReceiptSha256: string;
  phases: string[];
  baselinePath: string;
  syntheticRoot: string;
  outputRoot: string;
  bindingPreparedByInterruption?: boolean;
};
type Status = {
  clawId: string;
  rootPub: Ed25519PublicKey;
  seq: number;
  storeId: string;
  admissionDigest: string;
  binding: HybridIdentityKeySet | null;
};
type PreparedIdentityUpgrade = {
  signers: HybridIdentitySigner[];
  body: HybridIdentityMembershipBody;
};
const phase = process.argv[2];
assert(
  phase &&
    [
      "inventory",
      "staged-before-binding",
      "bind",
      "recover-floor",
      "verify-floor",
      "staged-after-floor",
      "verify-compatible-rollback",
    ].includes(phase),
);
const planPath = process.argv[3];
assert(planPath);
const plan = JSON.parse(await fs.readFile(planPath, "utf8")) as Plan;
assert.equal(plan.authorized, true);
assert(plan.phases.includes(phase));
assert.match(plan.candidateSourceCommit, /^[0-9a-f]{40}$/);
for (const value of [
  plan.sourceGraphReceiptSha256,
  plan.resourceAdmissionSha256,
  plan.installedGraphReceiptSha256,
]) {
  assert.match(value, /^[0-9a-f]{64}$/);
}
assert.equal(plan.syntheticRoot, "/work/state/synthetic");
assert.equal(plan.outputRoot, "/work/state/hybrid-identity-evaluation");
assert.equal(plan.baselinePath, "/work/state/unchanged-baseline.json");
const baseline = JSON.parse(await fs.readFile(plan.baselinePath, "utf8"));
assert.equal(baseline.sourceHead, "e1baa96644ed3a77cdac3a67c3b1bda8df070935");
for (const flag of [
  "genuineIssuer",
  "genuineDiscoveryRegistration",
  "genuineRelayTunnel",
  "genuineGatewayRpc",
]) {
  assert.equal(baseline[flag], true);
}
const url = "ws://127.0.0.1:18789";
const token = (await fs.readFile(path.join(plan.syntheticRoot, "gateway-a-token"), "utf8")).trim();
const seed = await fs.readFile(path.join(plan.syntheticRoot, "owner-device.seed"));
assert.equal(seed.length, 32);
const ed = await ed25519SignerFromSeed(seed);
const devicePub = formatEd25519PublicKey(ed.publicKey);
const edKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
  type: "pkcs8",
  format: "der",
});
const identity = {
  deviceId: createHash("sha256").update(ed.publicKey).digest("hex"),
  publicKeyPem: createPublicKey(edKey).export({ type: "spki", format: "pem" }),
  privateKeyPem: edKey.export({ type: "pkcs8", format: "pem" }),
};
await fs.mkdir(plan.outputRoot, { recursive: true, mode: 0o700 });
const recordPath = path.join(plan.outputRoot, "binding.json");
const keyPath = path.join(plan.outputRoot, "synthetic-ml-dsa-87.pkcs8");
const providers = (ml: ReturnType<typeof createPrivateKey>) => ({
  ed25519: (message: Uint8Array<ArrayBuffer>) => ed.sign(message),
  "ml-dsa-87": async (message: Uint8Array<ArrayBuffer>) => sign(null, message, ml),
});
const writeObservation = async (value: Record<string, unknown>) =>
  fs.writeFile(
    path.join(plan.outputRoot, `${phase}.json`),
    JSON.stringify(
      { candidateSourceCommit: plan.candidateSourceCommit, phase, ...value },
      null,
      2,
    ) + "\n",
    { mode: 0o600, flag: "wx" },
  );

const runtimeBytes = await fs.readFile("/inputs/runtime-admission.json");
assert.equal(
  createHash("sha256").update(runtimeBytes).digest("hex"),
  process.env.PQC_RUNTIME_ADMISSION_SHA256,
);
const runtime = JSON.parse(runtimeBytes.toString("utf8"));
assert.equal(runtime.authorized, true);
assert.equal(runtime.candidate_source_commit, plan.candidateSourceCommit);
const producerSha256 = createHash("sha256")
  .update(await fs.readFile(new URL(import.meta.url)))
  .digest("hex");
async function witness(caseId: string, observations: Record<string, unknown>) {
  const selected = runtime.staged_case_plan.cases.find((row: { id: string }) => row.id === caseId);
  assert(selected, `case ${caseId} absent from admitted matrix`);
  assert.equal(selected.producer_source, "/opt/candidate/scripts/hybrid-identity-evaluation.ts");
  assert.equal(selected.producer_source_sha256, producerSha256);
  assert.deepEqual(
    Object.keys(observations).toSorted((a, b) => a.localeCompare(b)),
    [...selected.required_observations].toSorted((a: string, b: string) => a.localeCompare(b)),
  );
  await fs.writeFile(
    path.join(plan.outputRoot, selected.witness),
    JSON.stringify(
      {
        case_id: caseId,
        candidate_source_commit: plan.candidateSourceCommit,
        producer_source_sha256: producerSha256,
        run_admission_sha256: process.env.PQC_RUNTIME_ADMISSION_SHA256,
        status: "passed",
        observations,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600, flag: "wx" },
  );
}

const rootSigner = async () => {
  const root = await deriveRootSigner(
    await decodeKit(
      (await fs.readFile(path.join(plan.syntheticRoot, "recovery-kit.txt"), "utf8")).trim(),
    ),
  );
  assert.equal(formatEd25519PublicKey(root.publicKey), baseline.rootPub);
  return root;
};
async function requireRpcRefusal(
  client: GatewayClient,
  action: string,
  input: Record<string, unknown>,
  codes: string[],
) {
  try {
    await rpc(client, action, input);
  } catch (error) {
    assert(
      isGatewayProtocolResponseError(error),
      "a transport/setup failure is not an authority refusal",
    );
    assert.equal(error.code, "INVALID_REQUEST");
    const details = error.details as { code?: unknown } | undefined;
    assert.equal(typeof details?.code, "string");
    assert(
      codes.includes(String(details!.code)),
      `unexpected authority refusal ${String(details!.code)}`,
    );
    return { code: error.code, authorityCode: String(details!.code) };
  }
  return assert.fail(`Gateway accepted ${action}`);
}
function corruptSignature(wire: string, algorithm: HybridIdentityAlgorithm): string {
  const original = JSON.parse(wire) as {
    signers: HybridIdentitySigner[];
    signatures: HybridIdentitySignature[];
  };
  const changed = JSON.parse(wire) as typeof original;
  const signers = changed.signers.filter((row) => row.alg === algorithm);
  assert.equal(signers.length, 1);
  const signatures = changed.signatures.filter((row) => row.kid === signers[0]!.kid);
  assert.equal(signatures.length, 1);
  const signature = signatures[0]!;
  const bytes = Buffer.from(signature.sig, "base64url");
  assert.equal(bytes.length, algorithm === "ed25519" ? 64 : 4627);
  bytes[0] = bytes[0]! ^ 1;
  signature.sig = bytes.toString("base64url");
  assert.notEqual(signature.sig, original.signatures.find((row) => row.kid === signature.kid)!.sig);
  assert.deepEqual(
    changed.signatures.filter((row) => row.kid !== signature.kid),
    original.signatures.filter((row) => row.kid !== signature.kid),
  );
  assert.deepEqual({ ...changed, signatures: original.signatures }, original);
  return canonicalize(changed);
}
async function recertify(client: GatewayClient, seq: number) {
  const root = await rootSigner();
  const now = Math.floor(Date.now() / 1000);
  const cert = await signStatement(
    "OwnerDeviceCert",
    {
      device_pub: devicePub,
      peer_keys: [baseline.ownerPeer],
      label: "Hybrid identity isolated owner",
      scope: "owner",
      caps: [...OWNER_CAPABILITIES],
      issued_at: now,
      expires_at: null,
      root_epoch: ROOT_EPOCH,
    },
    root,
  );
  const statement = await signStatement(
    "MembershipChange",
    { claw_id: baseline.clawId, seq, issued_at: now, target: { op: "add_owner_device", cert } },
    root,
  );
  assert.equal(
    (await rpc<{ status: string }>(client, "identity_upgrade_recover", { statement })).status,
    "applied",
  );
  return statement;
}

async function beforeBindingCases() {
  const client = await connect();
  try {
    const before = await status(client);
    assertIdentity(before);
    assert.equal(before.binding, null);
    const ml = generateKeyPairSync("ml-dsa-87");
    const publicKey = new Uint8Array(
      ml.publicKey.export({ type: "spki", format: "der" }).subarray(-2592),
    );
    const input = {
      devicePub,
      mlDsaPublicKey: bytesToBase64url(publicKey),
      operationId: randomBytes(16).toString("hex"),
    };
    const prepare = () =>
      rpc<{ signers: HybridIdentitySigner[]; body: HybridIdentityMembershipBody }>(
        client,
        "identity_upgrade_prepare",
        input,
      );
    const first = await prepare();
    const same = await prepare();
    assert.equal(first.body.target.plan_digest, same.body.target.plan_digest);
    assert.deepEqual(await status(client), before);
    await recertify(client, before.seq + 1);
    const advanced = await status(client);
    assert.equal(advanced.seq, before.seq + 1);
    assert.equal(advanced.binding, null);
    const second = await prepare();
    assert.equal(second.body.seq, advanced.seq + 1);
    assert.notEqual(second.body.target.plan_digest, first.body.target.plan_digest);
    const stale = await signHybridIdentityEnvelope(
      "MembershipChange",
      first.body,
      first.signers,
      providers(ml.privateKey),
    );
    const staleRefusal = await requireRpcRefusal(
      client,
      "identity_upgrade_commit",
      { statement: stale },
      ["seq_conflict"],
    );
    assert.deepEqual(await status(client), advanced);
    await witness("S02", {
      "plan digest": {
        first: first.body.target.plan_digest,
        reprepared: second.body.target.plan_digest,
        staleRefusal,
      },
      "old keys and tokens unchanged": {
        deviceId: identity.deviceId,
        devicePub,
        identitySeedSha256: createHash("sha256")
          .update(await fs.readFile(path.join(plan.syntheticRoot, "owner-device.seed")))
          .digest("hex"),
        binding: advanced.binding,
      },
      "seq/binding state": { before, after: advanced },
    });

    const outsider = await generateEd25519Signer();
    const outsiderPub = formatEd25519PublicKey(outsider.publicKey);
    const outsiderSigners = await hybridIdentitySigners(outsider.publicKey, publicKey);
    const outsiderWire = await signHybridIdentityEnvelope(
      "MembershipChange",
      { ...second.body, target: { ...second.body.target, device_pub: outsiderPub } },
      outsiderSigners,
      {
        ed25519: (message) => outsider.sign(message),
        "ml-dsa-87": async (message) => sign(null, message, ml.privateKey),
      },
    );
    const nonOwner = await requireRpcRefusal(
      client,
      "identity_upgrade_commit",
      { statement: outsiderWire },
      ["not_an_owner", "unknown_signer", "bad_signature"],
    );
    assert.deepEqual(await status(client), advanced);
    await witness("S03", {
      "real RPC refusal": nonOwner,
      "canonical store unchanged": { before: advanced, after: await status(client) },
      "role/scope ceilings unchanged": {
        requestedRole: "operator",
        requestedScopes: ["operator.admin"],
        unlistedSigner: outsiderPub,
        authoritativeOwner: devicePub,
      },
    });

    const wire = await signHybridIdentityEnvelope(
      "MembershipChange",
      second.body,
      second.signers,
      providers(ml.privateKey),
    );
    const other = await connect();
    let otherConnection;
    try {
      otherConnection = await requireRpcRefusal(
        other,
        "identity_upgrade_commit",
        { statement: wire },
        ["not_direct"],
      );
    } finally {
      await other.stopAndWait();
    }
    const foreignStore = await signHybridIdentityEnvelope(
      "MembershipChange",
      { ...second.body, target: { ...second.body.target, store_id: "0".repeat(96) } },
      second.signers,
      providers(ml.privateKey),
    );
    const storeRefusal = await requireRpcRefusal(
      client,
      "identity_upgrade_commit",
      { statement: foreignStore },
      ["target_mismatch"],
    );
    assert.deepEqual(await status(client), advanced);
    await witness("S04", {
      "physical store/subject match": { storeId: advanced.storeId, otherConnection, storeRefusal },
      "no effect on other principal": { before: advanced, after: await status(client) },
    });

    const parsed = JSON.parse(wire);
    const refusals: Record<string, unknown> = {};
    for (const [name, value] of Object.entries({
      omitted: { ...parsed, signatures: parsed.signatures.slice(0, 1) },
      duplicate: { ...parsed, signers: [parsed.signers[0], parsed.signers[0]] },
      extra: { ...parsed, signers: [...parsed.signers, parsed.signers[0]] },
      algorithm: {
        ...parsed,
        signers: parsed.signers.map((x: Record<string, unknown>, i: number) =>
          i === 0 ? { ...x, alg: "unknown" } : x,
        ),
      },
      keyId: {
        ...parsed,
        signers: parsed.signers.map((x: Record<string, unknown>, i: number) =>
          i === 0 ? { ...x, kid: "k2:" + "0".repeat(96) } : x,
        ),
      },
    })) {
      refusals[name] = await requireRpcRefusal(
        client,
        "identity_upgrade_commit",
        { statement: canonicalize(value) },
        ["malformed", "bad_signature"],
      );
    }
    assert.deepEqual(await status(client), advanced);
    await witness("S20", {
      "each negative guard": refusals,
      "state unchanged": { before: advanced, after: await status(client) },
    });
    const domain: Record<string, unknown> = {};
    for (const [name, value] of Object.entries({
      type: { ...parsed, type: "Revocation" },
      profile: { ...parsed, profile: "legacy1" },
      body: { ...parsed, body: { ...parsed.body, seq: parsed.body.seq + 1 } },
    })) {
      domain[name] = await requireRpcRefusal(
        client,
        "identity_upgrade_commit",
        { statement: canonicalize(value) },
        ["malformed", "bad_signature"],
      );
    }
    for (const algorithm of ["ed25519", "ml-dsa-87"] as const) {
      domain[algorithm] = await requireRpcRefusal(
        client,
        "identity_upgrade_commit",
        { statement: corruptSignature(wire, algorithm) },
        ["bad_signature"],
      );
      assert.deepEqual(await status(client), advanced);
    }
    await witness("S21", {
      "both signature checks bound to identical bytes": domain,
      "unchanged permission": { before: advanced, after: await status(client) },
    });
    assert.equal(wire[0], "{");
    const duplicateKey = `{"v":2,${wire.slice(1)}`;
    assert.deepEqual(JSON.parse(duplicateKey), parsed);
    const encoding: Record<string, unknown> = {};
    for (const [name, value] of Object.entries({
      noncanonical: JSON.stringify(parsed, null, 2),
      duplicateKey,
      oversized: " ".repeat(65537),
      wrongLength: canonicalize({
        ...parsed,
        signatures: parsed.signatures.map((x: { sig: string }, i: number) =>
          i === 0 ? { ...x, sig: x.sig.slice(1) } : x,
        ),
      }),
    })) {
      encoding[name] = await requireRpcRefusal(
        client,
        "identity_upgrade_commit",
        { statement: value },
        ["malformed"],
      );
    }
    assert.deepEqual(await status(client), advanced);
    await witness("S22", {
      "encoded limit before decode": encoding,
      "exact 32/64 and2592/4627 lengths": {
        edPublic: ed.publicKey.length,
        mlPublic: publicKey.length,
        signatures: parsed.signatures
          .map((x: { sig: string }) => Buffer.from(x.sig, "base64url").length)
          .toSorted((a: number, b: number) => a - b),
      },
      "no commit": { before: advanced, after: await status(client) },
    });
    const sequence: Record<string, unknown> = {};
    for (const [name, body] of Object.entries({
      old: { ...second.body, seq: advanced.seq },
      future: { ...second.body, seq: advanced.seq + 2 },
      foreignClaw: { ...second.body, claw_id: "claw_foreign" },
      foreignRoot: { ...second.body, target: { ...second.body.target, root_pub: outsiderPub } },
    })) {
      const signed = await signHybridIdentityEnvelope(
        "MembershipChange",
        body,
        second.signers,
        providers(ml.privateKey),
      );
      sequence[name] = await requireRpcRefusal(
        client,
        "identity_upgrade_commit",
        { statement: signed },
        ["malformed", "seq_conflict", "target_mismatch"],
      );
    }
    assert.deepEqual(await status(client), advanced);
    await witness("S24", {
      "seq/binding monotonic": { before: advanced, after: await status(client), sequence },
      "no foreign target write": { storeId: advanced.storeId, binding: null },
    });
    await competingOwners(client);
    await writeObservation({
      before,
      after: await status(client),
      cases: ["S02", "S03", "S04", "S10", "S20", "S21", "S22", "S24"],
      stagedCasesComplete: false,
    });
  } finally {
    await client.stopAndWait();
  }
}

type HybridIdentityProof = {
  signers: HybridIdentitySigner[];
  privateKey: ReturnType<typeof createPrivateKey>;
  wrongHost?: boolean;
  edSigner?: typeof ed;
  identity?: typeof identity;
  mutateAuth?: (wire: string) => string | Promise<string>;
};
const hellos = new WeakMap<GatewayClient, HelloOk>();
async function connect(
  hybridIdentity?: HybridIdentityProof,
  request: { identity?: typeof identity; role?: string; scopes?: string[] } = {},
): Promise<GatewayClient> {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const ready = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const proof =
    hybridIdentity &&
    createGatewayHybridIdentityDeviceAuth({
      clawId: baseline.clawId,
      host: hybridIdentity.wrongHost ? "redirected.invalid" : new URL(url).host,
      signers: hybridIdentity.signers,
      providers: {
        ed25519: (message) => (hybridIdentity.edSigner ?? ed).sign(message),
        "ml-dsa-87": async (message) => sign(null, message, hybridIdentity.privateKey),
      },
    });
  const client = new GatewayClient({
    url,
    token,
    deviceIdentity: request.identity ?? hybridIdentity?.identity ?? identity,
    sharedStateMode: "read-only",
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    role: request.role ?? "operator",
    scopes: request.scopes ?? ["operator.admin"],
    requestTimeoutMs: 30000,
    ...(proof
      ? {
          hybridIdentityDeviceAuth: async (params) => {
            const wire = await proof(params);
            return hybridIdentity?.mutateAuth ? hybridIdentity.mutateAuth(wire) : wire;
          },
        }
      : {}),
    onHelloOk: (hello) => {
      hellos.set(client, hello);
      resolve();
    },
    onConnectError: (error) => reject(error),
    onClose: (_code, reason) => reject(new Error(reason)),
  });
  client.start();
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, no) => {
        const timer = setTimeout(() => no(new Error("bounded Gateway connect timeout")), 30000);
        timer.unref();
      }),
    ]);
    return client;
  } catch (error) {
    await client.stopAndWait();
    throw error;
  }
}
const rpc = <T>(client: GatewayClient, action: string, input: Record<string, unknown> = {}) =>
  client.request<T>("openclawId.authority", { action, ...input }, { timeoutMs: 30000 });
const status = (client: GatewayClient) =>
  rpc<Status>(client, "identity_upgrade_status", { devicePub });
const assertIdentity = (current: Status) => {
  assert.equal(current.clawId, baseline.clawId);
  assert.equal(current.rootPub, baseline.rootPub);
  assert.match(current.storeId, /^[0-9a-f]{96}$/);
};

async function competingOwners(client: GatewayClient) {
  const root = await rootSigner();
  const now = Math.floor(Date.now() / 1000);
  const owners: Array<{
    name: string;
    signer: typeof ed;
    pub: Ed25519PublicKey;
    peer: ReturnType<typeof formatIrohEndpointKey>;
    cert: SignedStatement<"OwnerDeviceCert">;
    ml: { privateKey: ReturnType<typeof createPrivateKey> };
    publicKey: Uint8Array;
  }> = [];
  for (const name of ["race-a", "race-b"]) {
    const ownerSeed = randomBytes(32);
    const signer = await ed25519SignerFromSeed(ownerSeed);
    const pub = formatEd25519PublicKey(signer.publicKey);
    const endpointSeed = randomBytes(32);
    const endpointSigner = await ed25519SignerFromSeed(endpointSeed);
    const peer = formatIrohEndpointKey(endpointSigner.publicKey);
    const cert = await signStatement(
      "OwnerDeviceCert",
      {
        device_pub: pub,
        peer_keys: [peer],
        label: `Hybrid identity ${name}`,
        scope: "owner",
        caps: [...OWNER_CAPABILITIES],
        issued_at: now,
        expires_at: null,
        root_epoch: ROOT_EPOCH,
      },
      root,
    );
    const current = await status(client);
    const statement = await signStatement(
      "MembershipChange",
      {
        claw_id: baseline.clawId,
        seq: current.seq + 1,
        issued_at: now,
        target: { op: "add_owner_device", cert },
      },
      root,
    );
    assert.equal(
      (await rpc<{ status: string }>(client, "submit", { statement })).status,
      "applied",
    );
    const ml = generateKeyPairSync("ml-dsa-87");
    const publicKey = new Uint8Array(
      ml.publicKey.export({ type: "spki", format: "der" }).subarray(-2592),
    );
    await fs.writeFile(path.join(plan.outputRoot, `${name}.ed25519.seed`), ownerSeed, {
      mode: 0o600,
      flag: "wx",
    });
    await fs.writeFile(path.join(plan.outputRoot, `${name}.endpoint.seed`), endpointSeed, {
      mode: 0o600,
      flag: "wx",
    });
    await fs.writeFile(
      path.join(plan.outputRoot, `${name}.ml-dsa-87.pkcs8`),
      ml.privateKey.export({ type: "pkcs8", format: "der" }),
      { mode: 0o600, flag: "wx" },
    );
    owners.push({ name, signer, pub, peer, cert, ml, publicKey });
  }
  const other = await connect();
  try {
    const before = await status(client);
    const clients = [client, other];
    const proposals: Array<{ prepared: PreparedIdentityUpgrade; wire: string }> = [];
    for (let index = 0; index < owners.length; index++) {
      const owner = owners[index]!;
      const prepared = await rpc<PreparedIdentityUpgrade>(
        clients[index]!,
        "identity_upgrade_prepare",
        {
          devicePub: owner.pub,
          mlDsaPublicKey: bytesToBase64url(owner.publicKey),
          operationId: randomBytes(16).toString("hex"),
        },
      );
      assert.equal(prepared.body.seq, before.seq + 1);
      const wire = await signHybridIdentityEnvelope(
        "MembershipChange",
        prepared.body,
        prepared.signers,
        {
          ed25519: (message) => owner.signer.sign(message),
          "ml-dsa-87": async (message) => sign(null, message, owner.ml.privateKey),
        },
      );
      proposals.push({ prepared, wire });
    }
    const results = await Promise.allSettled(
      proposals.map((p, index) =>
        rpc<{ status: string }>(clients[index]!, "identity_upgrade_commit", { statement: p.wire }),
      ),
    );
    const winners = results.flatMap((r, index) =>
      r.status === "fulfilled" && r.value.status === "applied" ? [index] : [],
    );
    assert.equal(winners.length, 1);
    const winner = winners[0]!;
    const loser = 1 - winner;
    const refused = results[loser]!;
    assert.equal(refused.status, "rejected");
    if (refused.status === "rejected") {
      assert(isGatewayProtocolResponseError(refused.reason));
      assert.deepEqual(refused.reason.details, { code: "seq_conflict" });
    }
    const after = await status(client);
    assert.equal(after.seq, before.seq + 1);
    assert.equal(after.binding, null);
    const states = await Promise.all(
      owners.map((owner) =>
        rpc<Status>(client, "identity_upgrade_status", { devicePub: owner.pub }),
      ),
    );
    assert(states[winner]!.binding);
    assert.equal(states[loser]!.binding, null);
    await fs.writeFile(
      path.join(plan.outputRoot, "competing-owners.json"),
      JSON.stringify(
        {
          winner: owners[winner]!.name,
          loser: owners[loser]!.name,
          owners: owners.map((o, index) => ({
            name: o.name,
            devicePub: o.pub,
            peer: o.peer,
            cert: o.cert,
            signers: proposals[index]!.prepared.signers,
            wire: proposals[index]!.wire,
            status: states[index],
          })),
          before,
          after,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    await witness("S10", {
      "seq monotonic": { before, after },
      "no mixed key sets": states,
      "writer guard": {
        winner: owners[winner]!.pub,
        loser: owners[loser]!.pub,
        refusal: "seq_conflict",
      },
    });
  } finally {
    await other.stopAndWait();
  }
}

async function retainedOwner(name: string) {
  assert(["race-a", "race-b"].includes(name));
  const ownerSeed = await fs.readFile(path.join(plan.outputRoot, `${name}.ed25519.seed`));
  const signer = await ed25519SignerFromSeed(ownerSeed);
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), ownerSeed]),
    type: "pkcs8",
    format: "der",
  });
  const ownerIdentity = {
    deviceId: createHash("sha256").update(signer.publicKey).digest("hex"),
    publicKeyPem: createPublicKey(key).export({ type: "spki", format: "pem" }),
    privateKeyPem: key.export({ type: "pkcs8", format: "pem" }),
  };
  const saved = JSON.parse(
    await fs.readFile(path.join(plan.outputRoot, "competing-owners.json"), "utf8"),
  );
  const row = saved.owners.find((value: { name: string }) => value.name === name);
  assert(row);
  assert.equal(row.devicePub, formatEd25519PublicKey(signer.publicKey));
  const ml = createPrivateKey({
    key: await fs.readFile(path.join(plan.outputRoot, `${name}.ml-dsa-87.pkcs8`)),
    type: "pkcs8",
    format: "der",
  });
  return {
    saved,
    row,
    signer,
    identity: ownerIdentity,
    hybridIdentity: {
      signers: row.signers as HybridIdentitySigner[],
      privateKey: ml,
      edSigner: signer,
      identity: ownerIdentity,
    },
  };
}

async function afterFloorCases(hybridIdentity: HybridIdentityProof) {
  const client = await connect(hybridIdentity);
  try {
    const before = await status(client);
    assert.equal(before.binding?.floor, "ed25519-ml-dsa-87");
    const challenge: Record<string, unknown> = {};
    let captured = "";
    const capturing = await connect({
      ...hybridIdentity,
      mutateAuth: (wire) => {
        captured = wire;
        return wire;
      },
    });
    await capturing.stopAndWait();
    assert(captured);
    challenge.reused = await requireIdentityRefusal({
      ...hybridIdentity,
      mutateAuth: () => captured,
    });
    for (const [name, change] of Object.entries({
      nonce: { nonce: "0".repeat(32) },
      time: { signed_at: 0 },
      audience: { audience: "openclaw-id:foreign" },
      origin: { origin: "https://foreign.invalid" },
      credential: { credential_digest: "0".repeat(96) },
    })) {
      challenge[name] = await requireIdentityRefusal({
        ...hybridIdentity,
        mutateAuth: async (wire) => {
          const p = JSON.parse(wire);
          return signHybridIdentityEnvelope(
            "device-auth",
            { ...p.body, ...change },
            p.signers,
            providers(hybridIdentity.privateKey),
            4,
          );
        },
      });
    }
    assert.deepEqual(await status(client), before);
    await witness("S23", {
      "fresh connection challenge": challenge,
      "no token issued": { allTypedRefusals: true },
      "no role granted": { before, after: await status(client) },
    });
    const bad: Record<string, unknown> = {};
    for (const algorithm of ["ed25519", "ml-dsa-87"] as const) {
      bad[algorithm] = await requireIdentityRefusal({
        ...hybridIdentity,
        mutateAuth: (wire) => corruptSignature(wire, algorithm),
      });
      assert.deepEqual(await status(client), before);
    }
    const legacy = await requireIdentityRefusal();
    assert.deepEqual(await status(client), before);
    await witness("S14", {
      "no silent fallback": { badBridge: bad, subsequentLegacy: legacy },
      "floor retained after restart": before.binding,
    });
    const restricted = await connect(hybridIdentity, { scopes: ["operator.read"] });
    const denied: Record<string, unknown> = {};
    try {
      assert.deepEqual(hellos.get(restricted)?.auth.scopes, ["operator.read"]);
      for (const method of ["openclawId.authority", "config.set"]) {
        try {
          await restricted.request(
            method,
            method === "openclawId.authority"
              ? {
                  action: "identity_upgrade_prepare",
                  devicePub,
                  mlDsaPublicKey: "",
                  operationId: "",
                }
              : {},
          );
          assert.fail("restricted method succeeded");
        } catch (error) {
          assert(isGatewayProtocolResponseError(error));
          assert.equal(error.code, "FORBIDDEN");
          denied[method] = { code: error.code, requiredAuthority: "operator.admin" };
        }
      }
    } finally {
      await restricted.stopAndWait();
    }
    assert.deepEqual(await status(client), before);
    await witness("S25", {
      "actor/action/resource/required-authority result": {
        deviceId: identity.deviceId,
        role: "operator",
        scopes: ["operator.read"],
        denied,
      },
      "no signer-derived privilege": { before, after: await status(client) },
    });
    const publicKey = createPublicKey(hybridIdentity.privateKey);
    const message = Buffer.from("hybrid identity maintained-provider negative");
    const signature = sign(null, message, hybridIdentity.privateKey);
    assert.equal(signature.length, 4627);
    assert.equal(publicKey.export({ type: "spki", format: "der" }).subarray(-2592).length, 2592);
    assert(verify(null, message, publicKey, signature));
    assert(!verify(null, Buffer.from("different message"), publicKey, signature));
    const other = generateKeyPairSync("ml-dsa-87");
    assert(!verify(null, message, other.publicKey, signature));
    const altered = Buffer.from(signature);
    const firstByte = altered[0];
    assert(firstByte !== undefined);
    altered[0] = firstByte ^ 1;
    assert(!verify(null, message, publicKey, altered));
    assert.match(runtime.u05_provider_evidence_receipt_sha256, /^[0-9a-f]{64}$/);
    await witness("S27", {
      "Node/runtime/OpenSSL versions": { node: process.version, openssl: process.versions.openssl },
      "2592/4627 sizes": { publicKey: 2592, signature: signature.length },
      "wrong-message/key/signature rejection": {
        differentMessage: true,
        differentKey: true,
        alteredSignature: true,
        gatewayRefusal: bad,
      },
      "U05 evidence reuse scope": {
        receipt: runtime.u05_provider_evidence_receipt_sha256,
        scope: "accepted unchanged OpenSSL/CryptoKit interop",
      },
    });

    const race = JSON.parse(
      await fs.readFile(path.join(plan.outputRoot, "competing-owners.json"), "utf8"),
    );
    const selected = await retainedOwner(race.winner);
    const root = await rootSigner();
    const active = await connect(selected.hybridIdentity);
    const oldHello = hellos.get(active)!;
    await active.stopAndWait();
    const beforeRevoke = await status(client);
    const revocation = await signStatement(
      "Revocation",
      {
        claw_id: baseline.clawId,
        seq: beforeRevoke.seq,
        target_fp: await fingerprint(selected.row.devicePub),
        target_kind: "owner_device",
        reason: "Hybrid identity isolated recovery proof",
        root_epoch: ROOT_EPOCH,
        issued_at: Math.floor(Date.now() / 1000),
      },
      root,
    );
    const removal = await rpc<{ status: string; removal: unknown }>(client, "submit", {
      statement: revocation,
    });
    assert.equal(removal.status, "applied");
    const revoked = await status(client);
    const revokedConnect = await requireIdentityRefusal(selected.hybridIdentity);
    const stale = await requireRpcRefusal(
      client,
      "identity_upgrade_commit",
      { statement: selected.row.wire },
      ["not_an_owner"],
    );
    assert.deepEqual(await status(client), revoked);
    await witness("S18", {
      "real owner lookup": { revokedConnect, stale },
      "no mapping/role/token write": { before: revoked, after: await status(client) },
    });

    const missingEnv = {
      ...process.env,
      OPENCLAW_STATE_DIR: path.join(plan.outputRoot, "missing-credential-case"),
    };
    assert.equal(loadDeviceIdentityIfPresent({ env: missingEnv }), null);
    assert.throws(
      () =>
        new GatewayClient({
          url,
          token,
          sharedStateMode: "read-only",
          hybridIdentityDeviceAuth: createGatewayHybridIdentityDeviceAuth({
            clawId: baseline.clawId,
            host: new URL(url).host,
            signers: selected.hybridIdentity.signers,
            providers: {
              ed25519: (m) => selected.signer.sign(m),
              "ml-dsa-87": async (m) => sign(null, m, selected.hybridIdentity.privateKey),
            },
          }),
        }),
      /explicitly supplied existing device identity/,
    );
    const now = Math.floor(Date.now() / 1000);
    const renewedCert = await signStatement(
      "OwnerDeviceCert",
      { ...selected.row.cert.body, issued_at: now },
      root,
    );
    const recovered = await signStatement(
      "MembershipChange",
      {
        claw_id: baseline.clawId,
        seq: revoked.seq + 1,
        issued_at: now,
        target: { op: "add_owner_device", cert: renewedCert },
      },
      root,
    );
    assert.equal(
      (await rpc<{ status: string }>(client, "identity_upgrade_recover", { statement: recovered }))
        .status,
      "applied",
    );
    const recoveredState = await rpc<Status>(client, "identity_upgrade_status", {
      devicePub: selected.row.devicePub,
    });
    assert(recoveredState.binding?.recovery);
    assert.equal(recoveredState.binding.recovery.membership_seq, recoveredState.seq);
    const restored = await connect(selected.hybridIdentity);
    await restored.stopAndWait();
    await witness("S16", {
      "revocation sequence": { before: beforeRevoke.seq, revoked: revoked.seq },
      "current admitted roles": { revokedConnect, restoredDevice: selected.identity.deviceId },
      "fresh recovery admission": recoveredState,
    });
    await witness("S17", {
      "old access disposition": { missingIdentity: null, revokedConnect },
      "fresh approval": { currentRoot: baseline.rootPub, recovery: recoveredState },
      "stable-ID policy unchanged": {
        deviceId: selected.identity.deviceId,
        devicePub: selected.row.devicePub,
      },
    });

    const credentialEnv = {
      ...process.env,
      OPENCLAW_STATE_DIR: path.join(plan.outputRoot, "corrupt-credential-case"),
    };
    const stored = insertStoredDeviceIdentityIfAbsent(
      { ...selected.identity, createdAtMs: Date.now() },
      { env: credentialEnv },
    );
    assert.equal(stored.deviceId, selected.identity.deviceId);
    assert(oldHello.auth.deviceToken, "actual Gateway did not issue the token needed by S19");
    await storeDeviceAuthToken({
      env: credentialEnv,
      deviceId: stored.deviceId,
      role: oldHello.auth.role,
      token: oldHello.auth.deviceToken,
      scopes: oldHello.auth.scopes,
    });
    {
      using custody = openClientCredentialCustody(credentialEnv, {
        createIfMissing: false,
        migration: true,
      });
      assert(custody);
      runSqliteImmediateTransactionSync(custody.database, () => {
        custody.database
          .prepare("UPDATE device_identities SET device_id=? WHERE identity_key='primary'")
          .run("corrupt");
      });
    }
    for (const load of [loadDeviceIdentityIfPresent, loadOrCreateDeviceIdentity]) {
      assert.throws(() => load({ env: credentialEnv }), /invalid persisted device identity/);
    }
    const tokenBefore = await loadDeviceAuthToken({
      env: credentialEnv,
      deviceId: stored.deviceId,
      role: oldHello.auth.role,
    });
    assert.equal(tokenBefore?.token, oldHello.auth.deviceToken);
    const repair = await repairInvalidCanonicalIdentity(credentialEnv, "primary");
    assert.equal(repair.warnings.length, 0);
    assert.deepEqual(loadDeviceIdentityIfPresent({ env: credentialEnv }), selected.identity);
    const tokenAfter = await loadDeviceAuthToken({
      env: credentialEnv,
      deviceId: stored.deviceId,
      role: oldHello.auth.role,
    });
    assert.deepEqual(tokenAfter, tokenBefore);
    await witness("S19", {
      "token not attached to new key": {
        deviceId: stored.deviceId,
        tokenSha256: createHash("sha256").update(tokenBefore!.token).digest("hex"),
      },
      "preserved bytes": {
        publicKeySha256: createHash("sha256").update(stored.publicKeyPem).digest("hex"),
        sameIdentity: true,
      },
      "typed recovery": repair,
    });
    await runHybridIdentityAccessLoss({
      baseline,
      outputRoot: plan.outputRoot,
      root,
      primaryDevicePub: devicePub,
      authority: <T>(action: string, input: Record<string, unknown> = {}) =>
        rpc<T>(client, action, input),
      gatewayRequest: <T>(method: string, input: Record<string, unknown>) =>
        client.request<T>(method, input),
      writeWitness: (observations) => witness("S26", observations),
    });
    await writeObservation({
      before,
      after: await status(client),
      removal,
      cases: ["S14", "S16", "S17", "S18", "S19", "S23", "S25", "S26", "S27"],
      stagedCasesComplete: false,
    });
  } finally {
    await client.stopAndWait();
  }
}

async function requireIdentityRefusal(hybridIdentity?: Parameters<typeof connect>[0]) {
  let unexpected: GatewayClient;
  try {
    unexpected = await connect(hybridIdentity);
  } catch (error) {
    // A timeout, disconnect, unavailable Gateway or local signing error proves nothing
    // about the server's identity floor. Require its correlated protocol response.
    assert(isGatewayProtocolResponseError(error), "expected a Gateway response rejection");
    assert.equal(error.code, "INVALID_REQUEST");
    assert.equal(
      readConnectErrorDetailCode(error.details),
      ConnectErrorDetailCodes.DEVICE_AUTH_SIGNATURE_INVALID,
    );
    return { code: error.code, detailCode: readConnectErrorDetailCode(error.details) };
  }
  await unexpected.stopAndWait();
  return assert.fail("Gateway accepted an identity proof that should be refused");
}

if (phase === "staged-before-binding") {
  await beforeBindingCases();
} else if (phase === "inventory") {
  const client = await connect();
  try {
    const current = await status(client);
    assertIdentity(current);
    assert.equal(current.binding, null);
    const databasePath = runtime.sqlite_rpc_lease.database_path;
    assert.equal(databasePath, "/work/state/gateway-a/state/openclaw.sqlite");
    const stat = await fs.stat(databasePath);
    let schema: number;
    {
      using db = openNodeSqliteDatabase(databasePath, { readOnly: true });
      schema = readSqliteUserVersion(db);
    }
    const old = runtime.complete_delivery.old_artifact_custody;
    assert.equal(old.source_revision, "ba32dcf00fb71074f3e8bac94d14c1cb009430a0");
    assert.equal(
      old.package_archive_sha256,
      "2709021defe90381cc92b84d0da551de5bf821d1e70cbb982fda686be435e884",
    );
    assert.match(old.authentication_receipt_sha256, /^[0-9a-f]{64}$/);
    const installed = {
      packageJsonSha256: createHash("sha256")
        .update(await fs.readFile("/opt/old/package.json"))
        .digest("hex"),
      entrySha256: createHash("sha256")
        .update(await fs.readFile("/opt/old/openclaw.mjs"))
        .digest("hex"),
    };
    assert.deepEqual(installed, old.installed_entry_hashes);
    assert.deepEqual(await status(client), current);
    await witness("S01", {
      "artifact integrity/source": { ...old, installed },
      "state schema/key/public ID hashes": {
        schema,
        physical: { device: stat.dev, inode: stat.ino },
        deviceId: identity.deviceId,
        devicePub,
        seedSha256: createHash("sha256").update(seed).digest("hex"),
        current,
      },
      "no state change": { before: current, after: await status(client) },
    });
    await writeObservation({
      current,
      existingDeviceId: identity.deviceId,
      baselineObserved: true,
      stagedCasesComplete: false,
    });
  } finally {
    await client.stopAndWait();
  }
} else if (phase === "bind") {
  assert.equal(plan.bindingPreparedByInterruption, true);
  const saved = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.equal(saved.interruptionProof, true);
  assert.equal(saved.devicePub, devicePub);
  assert.equal(saved.existingDeviceId, identity.deviceId);
  const ml = createPrivateKey({ key: await fs.readFile(keyPath), type: "pkcs8", format: "der" });
  const client = await connect();
  try {
    const before = await status(client);
    assertIdentity(before);
    assert.equal(before.binding?.digest, saved.after.binding.digest);
    assert.equal(before.binding?.floor, "legacy1");
    const replay = await rpc<{ status: string; removal: unknown }>(
      client,
      "identity_upgrade_commit",
      { statement: saved.wire },
    );
    assert.equal(replay.status, "applied");
    assert.equal(replay.removal, null);
    const after = await status(client);
    assert.deepEqual(after, before);
    await witness("S05", {
      "canonical bytes/signatures": {
        wireSha256: createHash("sha256").update(saved.wire).digest("hex"),
        signers: saved.signers,
      },
      "real durable mapping": after,
      "same claw/device ID/role/scopes/old public key": {
        clawId: after.clawId,
        deviceId: identity.deviceId,
        role: "operator",
        scopes: ["operator.admin"],
        devicePub,
      },
      "actual connect permission": {
        storeId: after.storeId,
        admissionDigest: after.admissionDigest,
      },
    });
    await witness("S06", {
      "close/reopen state": { before: saved.before, reopened: before },
      "seq once": { before: saved.before.seq, after: after.seq },
      "role settlement/Stop effects once": { replay, after },
    });
    const conflicting = JSON.parse(saved.wire);
    conflicting.body.issued_at += 1;
    const conflictWire = await signHybridIdentityEnvelope(
      "MembershipChange",
      conflicting.body,
      saved.signers,
      providers(ml),
    );
    const conflict = await requireRpcRefusal(
      client,
      "identity_upgrade_commit",
      { statement: conflictWire },
      ["target_mismatch"],
    );
    assert.deepEqual(await status(client), after);
    await witness("S07", {
      "no new key association": { conflict, binding: after.binding },
      "seq unchanged": { before: after.seq, after: (await status(client)).seq },
    });
    const premature: HybridIdentityMembershipBody = {
      claw_id: baseline.clawId,
      seq: after.seq + 1,
      issued_at: Math.floor(Date.now() / 1000),
      target: {
        op: "set_identity_floor",
        operation_id: randomBytes(16).toString("hex"),
        root_pub: after.rootPub,
        device_pub: devicePub,
        plan_digest: after.binding!.plan_digest,
        store_id: after.storeId,
        admission_digest: after.admissionDigest,
        recovery_source_digest: "0".repeat(96),
      },
    };
    const refusal = await requireRpcRefusal(
      client,
      "identity_upgrade_floor",
      {
        statement: await signHybridIdentityEnvelope(
          "MembershipChange",
          premature,
          saved.signers,
          providers(ml),
        ),
      },
      ["bad_proof"],
    );
    assert.deepEqual(await status(client), after);
    await witness("S12", {
      "no floor write": { before: after, after: await status(client) },
      "typed recovery next action": refusal,
    });
    await writeObservation({
      before: saved.before,
      after,
      existingDeviceId: identity.deviceId,
      actualRpcCommit: true,
      idempotentReplay: true,
      interruptionProof: true,
      stagedCasesComplete: false,
    });
  } finally {
    await client.stopAndWait();
  }
} else {
  const saved = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.equal(saved.devicePub, devicePub);
  assert.equal(saved.existingDeviceId, identity.deviceId);
  const ml = createPrivateKey({ key: await fs.readFile(keyPath), type: "pkcs8", format: "der" });
  assert.equal(ml.asymmetricKeyType, "ml-dsa-87");
  const hybridIdentity = { signers: saved.signers as HybridIdentitySigner[], privateKey: ml };
  if (phase === "staged-after-floor") {
    await afterFloorCases(hybridIdentity);
  } else if (phase === "recover-floor") {
    const client = await connect();
    try {
      const before = await status(client);
      assertIdentity(before);
      assert.equal(before.binding?.digest, saved.after.binding.digest);
      assert.equal(before.binding?.floor, "legacy1");
      assert.equal(
        (
          await rpc<{ status: string }>(client, "identity_upgrade_commit", {
            statement: saved.wire,
          })
        ).status,
        "applied",
      );
      const root = await deriveRootSigner(
        await decodeKit(
          (await fs.readFile(path.join(plan.syntheticRoot, "recovery-kit.txt"), "utf8")).trim(),
        ),
      );
      assert.equal(formatEd25519PublicKey(root.publicKey), baseline.rootPub);
      const now = Math.floor(Date.now() / 1000);
      const cert = await signStatement(
        "OwnerDeviceCert",
        {
          device_pub: devicePub,
          peer_keys: [baseline.ownerPeer],
          label: "Hybrid identity isolated owner",
          scope: "owner",
          caps: [...OWNER_CAPABILITIES],
          issued_at: now,
          expires_at: null,
          root_epoch: ROOT_EPOCH,
        },
        root,
      );
      const recovered = await signStatement(
        "MembershipChange",
        {
          claw_id: baseline.clawId,
          seq: before.seq + 1,
          issued_at: now,
          target: { op: "add_owner_device", cert },
        },
        root,
      );
      assert.equal(
        (
          await rpc<{ status: string }>(client, "identity_upgrade_recover", {
            statement: recovered,
          })
        ).status,
        "applied",
      );
      const observed = await status(client);
      assertIdentity(observed);
      assert(observed.binding?.recovery);
      assert.equal(observed.binding.recovery.membership_seq, observed.seq);
      assert.equal(observed.binding.recovery.store_id, observed.storeId);
      const body: HybridIdentityMembershipBody = {
        claw_id: baseline.clawId,
        seq: observed.seq + 1,
        issued_at: now,
        target: {
          op: "set_identity_floor",
          operation_id: randomBytes(16).toString("hex"),
          root_pub: formatEd25519PublicKey(root.publicKey),
          device_pub: devicePub,
          plan_digest: observed.binding.plan_digest,
          store_id: observed.storeId,
          admission_digest: observed.admissionDigest,
          recovery_source_digest: observed.binding.recovery.source_digest,
        },
      };
      const wire = await signHybridIdentityEnvelope(
        "MembershipChange",
        body,
        hybridIdentity.signers,
        providers(ml),
      );
      assert.equal(
        (await rpc<{ status: string }>(client, "identity_upgrade_floor", { statement: wire }))
          .status,
        "applied",
      );
      const upgraded = await connect(hybridIdentity);
      try {
        const after = await status(upgraded);
        assert.equal(after.binding?.floor, "ed25519-ml-dsa-87");
        assert.equal(after.seq, observed.seq + 1);
        await witness("S11", {
          "actual usable RPC/connect after reopen": {
            before,
            after,
            hello: hellos.get(upgraded)?.server,
          },
          "revocation current": { seq: observed.seq, devicePub },
          "artifact/runtime versions": {
            candidate: plan.candidateSourceCommit,
            node: process.version,
            openssl: process.versions.openssl,
          },
          "recovery observation bound to exact plan": observed.binding.recovery,
        });
        await writeObservation({
          before,
          recovery: observed,
          after,
          floorWire: wire,
          genuineCurrentRootRecovery: true,
          stagedCasesComplete: false,
        });
      } finally {
        await upgraded.stopAndWait();
      }
    } finally {
      await client.stopAndWait();
    }
  } else {
    const legacyRefusal = await requireIdentityRefusal();
    const redirectedRefusal = await requireIdentityRefusal({ ...hybridIdentity, wrongHost: true });
    const client = await connect(hybridIdentity);
    try {
      const current = await status(client);
      assertIdentity(current);
      assert.equal(current.binding?.floor, "ed25519-ml-dsa-87");
      assert.equal(current.binding?.digest, saved.after.binding.digest);
      const race = JSON.parse(
        await fs.readFile(path.join(plan.outputRoot, "competing-owners.json"), "utf8"),
      );
      const unselected = await retainedOwner(race.loser);
      const legacyOther = await connect(undefined, { identity: unselected.identity });
      const otherHello = hellos.get(legacyOther)!;
      await legacyOther.stopAndWait();
      if (phase === "verify-floor") {
        await witness("S13", {
          "old-only refusal for selected principal": legacyRefusal,
          "other old principals still work": {
            deviceId: unselected.identity.deviceId,
            hello: otherHello.server,
            role: otherHello.auth.role,
            scopes: otherHello.auth.scopes,
          },
          "hybrid identity authentication accepted": { current, hello: hellos.get(client)?.server },
        });
      }
      if (phase === "verify-compatible-rollback") {
        const old = JSON.parse(
          await fs.readFile(path.join(plan.outputRoot, "authentic-old-refusal.json"), "utf8"),
        );
        const supervisor = JSON.parse(
          await fs.readFile(path.join(plan.outputRoot, "supervisor.json"), "utf8"),
        );
        const oldEvent = supervisor.events.find(
          (event: { event: string }) => event.event === "old-reader-refusal",
        );
        assert(oldEvent);
        assert.notEqual(old.exit_code, 0);
        assert.equal(old.expected_refusal, "uses newer schema version 43; this build supports 41.");
        await witness("S15", {
          "old binary identity": old,
          "no destructive old writer": oldEvent,
          "recovery remains usable": { current, hello: hellos.get(client)?.server },
        });
        const inventory = JSON.parse(
          await fs.readFile(path.join(plan.outputRoot, "inventory.json"), "utf8"),
        );
        const recovery = JSON.parse(
          await fs.readFile(path.join(plan.outputRoot, "recover-floor.json"), "utf8"),
        );
        await witness("S28", {
          "official old tgz integrity/attestation verification":
            runtime.complete_delivery.old_artifact_custody,
          "candidate source/build hashes": {
            source: plan.candidateSourceCommit,
            sourceGraph: plan.sourceGraphReceiptSha256,
            installedGraph: plan.installedGraphReceiptSha256,
          },
          "actual WS replies": {
            selected: hellos.get(client)?.server,
            other: otherHello.server,
            legacyRefusal,
            redirectedRefusal,
          },
          "state reopen/rollback observations": { inventory, recovery, current, oldEvent },
        });
      }
      await writeObservation({
        current,
        legacyRefusal,
        redirectedRefusal,
        genuineGatewayConnect: true,
        compatibleRuntimeRecovery: phase === "verify-compatible-rollback",
        stagedCasesComplete: false,
      });
    } finally {
      await client.stopAndWait();
    }
  }
}

// This release proof is admitted only by the isolated identity-upgrade proof supervisor.
// It uses the existing physical store and actual Gateway RPC, not a test claw.
import assert from "node:assert/strict";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { it, vi } from "vitest";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  bytesToBase64url,
  ed25519SignerFromSeed,
  formatEd25519PublicKey,
  signHybridIdentityEnvelope,
  type HybridIdentityMembershipBody,
  type HybridIdentitySigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import { GatewayClient } from "../client.js";
import { startGatewayServer, type GatewayServer } from "../server.js";

const parameters: string[] = [];
const fault = useSqliteWorkerFault([
  { match: /^insert into plugin_state_entries\b/u, parametersInclude: parameters, exitOnMatch: 1 },
  {
    match: /^insert into plugin_state_entries\b/u,
    parametersInclude: parameters,
    exitAfterCommit: true,
  },
]);

it.runIf(process.env.PQC_COMMAND_ID === "hybrid-identity-first-proof")(
  "reopens the admitted physical Gateway store after exact writer interruption before and after COMMIT",
  async () => {
    const raw = await fs.readFile("/inputs/runtime-admission.json");
    const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    assert.equal(sha(raw), process.env.PQC_RUNTIME_ADMISSION_SHA256);
    const admission = JSON.parse(raw.toString("utf8"));
    assert.equal(admission.authorized, true);
    assert.equal(admission.original_uuid, "01a24d94-fa31-7ab2-af27-bdda1879d566");
    assert.equal(
      admission.sqlite_rpc_lease.database_path,
      "/work/state/gateway-a/state/openclaw.sqlite",
    );
    assert.equal(admission.sqlite_rpc_lease.rpc_endpoint, "ws://127.0.0.1:18789");
    assert(Date.now() / 1000 < admission.absolute_deadline_unix);
    const output = "/work/state/hybrid-identity-evaluation";
    const baseline = JSON.parse(await fs.readFile("/work/state/unchanged-baseline.json", "utf8"));
    assert.equal(baseline.genuineGatewayRpc, true);
    const token = (await fs.readFile("/work/state/synthetic/gateway-a-token", "utf8")).trim();
    const seed = await fs.readFile("/work/state/synthetic/owner-device.seed");
    const ed = await ed25519SignerFromSeed(seed);
    const devicePub = formatEd25519PublicKey(ed.publicKey);
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
      type: "pkcs8",
      format: "der",
    });
    const identity = {
      deviceId: sha(ed.publicKey),
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
      publicKeyPem: createPublicKey(privateKey).export({ type: "spki", format: "pem" }),
    };
    parameters.push("core:openclaw-id", "@retained.claw", `identity-key-set:${devicePub}`);
    const ml = generateKeyPairSync("ml-dsa-87");
    const mlPublic = new Uint8Array(
      ml.publicKey.export({ type: "spki", format: "der" }).subarray(-2592),
    );
    const providers = {
      ed25519: (message: Uint8Array<ArrayBuffer>) => ed.sign(message),
      "ml-dsa-87": async (message: Uint8Array<ArrayBuffer>) => sign(null, message, ml.privateKey),
    };
    const dbIdentity = async () => {
      const stat = await fs.stat(admission.sqlite_rpc_lease.database_path);
      return { device: stat.dev, inode: stat.ino };
    };
    const physical = await dbIdentity();
    vi.stubEnv("OPENCLAW_STATE_DIR", "/work/state/gateway-a");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "/work/state/gateway-a/openclaw.json");
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", token);
    vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "1");
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
    let server: GatewayServer | undefined;
    let client: GatewayClient | undefined;
    const open = async () => {
      assert.equal(server, undefined);
      assert.equal(client, undefined);
      assert.deepEqual(await dbIdentity(), physical);
      server = await startGatewayServer(18789, {
        bind: "loopback",
        auth: { mode: "token", token },
        controlUiEnabled: false,
      });
      await server.startupSettled;
      let yes!: () => void;
      let no!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        yes = resolve;
        no = reject;
      });
      client = new GatewayClient({
        url: "ws://127.0.0.1:18789",
        token,
        deviceIdentity: identity,
        sharedStateMode: "read-only",
        clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        role: "operator",
        scopes: ["operator.admin"],
        requestTimeoutMs: 30000,
        onHelloOk: () => yes(),
        onConnectError: no,
      });
      client.start();
      await ready;
    };
    const close = async () => {
      fault.disable();
      if (client) {
        await client.stopAndWait();
        client = undefined;
      }
      if (server) {
        await server.close({ reason: "Hybrid identity writer interruption" });
        server = undefined;
      }
      assert.deepEqual(await dbIdentity(), physical);
    };
    type Status = {
      seq: number;
      storeId: string;
      binding: null | { digest: string; floor: string };
    };
    const rpc = <T>(action: string, input: Record<string, unknown> = {}) => {
      assert(client);
      return client.request<T>("openclawId.authority", { action, ...input }, { timeoutMs: 30000 });
    };
    const status = () => rpc<Status>("identity_upgrade_status", { devicePub });
    const writeCase = async (id: string, observations: Record<string, unknown>) => {
      const selected = admission.staged_case_plan.cases.find(
        (row: { id: string }) => row.id === id,
      );
      assert(selected);
      assert.equal(
        selected.producer_source,
        "/opt/candidate/src/gateway/openclaw-id/hybrid-identity.interruption.e2e.test.ts",
      );
      const sourceHash = sha(await fs.readFile(new URL(import.meta.url)));
      assert.equal(selected.producer_source_sha256, sourceHash);
      assert.deepEqual(
        Object.keys(observations).toSorted(),
        selected.required_observations.toSorted(),
      );
      await fs.writeFile(
        path.join(output, selected.witness),
        JSON.stringify(
          {
            case_id: id,
            candidate_source_commit: admission.candidate_source_commit,
            producer_source_sha256: sourceHash,
            run_admission_sha256: process.env.PQC_RUNTIME_ADMISSION_SHA256,
            status: "passed",
            observations,
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600, flag: "wx" },
      );
    };
    try {
      await open();
      const before = await status();
      assert.equal(before.binding, null);
      const prepare = () =>
        rpc<{ signers: HybridIdentitySigner[]; body: HybridIdentityMembershipBody }>(
          "identity_upgrade_prepare",
          {
            devicePub,
            mlDsaPublicKey: bytesToBase64url(mlPublic),
            operationId: randomBytes(16).toString("hex"),
          },
        );
      const first = await prepare();
      const beforeWire = await signHybridIdentityEnvelope(
        "MembershipChange",
        first.body,
        first.signers,
        providers,
      );
      fault.enable(0);
      let beforeOutcome: unknown;
      try {
        beforeOutcome = await rpc("identity_upgrade_commit", { statement: beforeWire });
      } catch (error) {
        beforeOutcome = { rejected: String(error) };
      }
      assert.equal(
        fault.observation(0),
        1,
        "the actual owning writer must terminate before the selected INSERT",
      );
      await close();
      await open();
      const reopenedBefore = await status();
      assert.equal(reopenedBefore.seq, before.seq);
      assert.equal(reopenedBefore.binding, null);
      assert.equal(reopenedBefore.storeId, before.storeId);
      await writeCase("S08", {
        "old client admission": { deviceId: identity.deviceId, reopened: reopenedBefore },
        "no partial partitions": {
          before,
          reopened: reopenedBefore,
          physical,
          writerBoundary: 1,
          beforeOutcome,
        },
        "no silent identity regeneration": {
          devicePub,
          seedSha256: sha(await fs.readFile("/work/state/synthetic/owner-device.seed")),
        },
      });
      const second = await prepare();
      const wire = await signHybridIdentityEnvelope(
        "MembershipChange",
        second.body,
        second.signers,
        providers,
      );
      await fs.writeFile(
        path.join(output, "synthetic-ml-dsa-87.pkcs8"),
        ml.privateKey.export({ type: "pkcs8", format: "der" }),
        { mode: 0o600, flag: "wx" },
      );
      fault.enable(1);
      let commitOutcome: unknown;
      try {
        commitOutcome = await rpc("identity_upgrade_commit", { statement: wire });
      } catch (error) {
        commitOutcome = { rejected: String(error) };
      }
      assert.equal(
        fault.observation(1),
        2,
        "the actual owning writer must terminate after real COMMIT and before its reply",
      );
      await close();
      await open();
      const after = await status();
      assert.equal(after.seq, before.seq + 1);
      assert.equal(after.binding?.floor, "legacy1");
      assert.equal(after.storeId, before.storeId);
      const replay = await rpc<{ status: string; removal: unknown }>("identity_upgrade_commit", {
        statement: wire,
      });
      assert.equal(replay.status, "applied");
      assert.equal(replay.removal, null);
      assert.deepEqual(await status(), after);
      await fs.writeFile(
        path.join(output, "binding.json"),
        JSON.stringify(
          {
            before,
            after,
            wire,
            signers: second.signers,
            devicePub,
            existingDeviceId: identity.deviceId,
            candidateSourceCommit: admission.candidate_source_commit,
            interruptionProof: true,
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600, flag: "wx" },
      );
      await writeCase("S09", {
        "fresh authoritative read": { after, physical, writerBoundary: 2, commitOutcome },
        "idempotent effects": { replay },
        "no repeated mutation": { beforeReplay: after, afterReplay: await status() },
      });
    } finally {
      await close();
      vi.unstubAllEnvs();
    }
  },
  180000,
);

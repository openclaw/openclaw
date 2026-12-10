import { createHash } from "node:crypto";
import { afterEach, expect, vi } from "vitest";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import type { ConnectParams } from "../../packages/gateway-protocol/src/index.js";
import {
  bytesToBase64url,
  fingerprint,
  formatEd25519PublicKey,
  signStatement,
  utf8,
  type HybridIdentityMembershipBody,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { stateTest } from "../plugin-state/plugin-state-fixtures.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import {
  buildGatewayHybridIdentityBody,
  prepareGatewayIdentityProfile,
} from "./hybrid-identity-device-auth.js";
import { createOpenClawIdAuthority } from "./openclaw-id/authority.js";
import { readStoredClaw, writeStoredClaw } from "./openclaw-id/claw-store.js";
import { setDeviceTokenBindingOwner } from "./openclaw-id/device-token-binding.js";
import {
  ephemeralMlDsa87,
  signedHybridIdentity,
} from "./openclaw-id/hybrid-identity.test-support.js";
import { linkedClaw } from "./openclaw-id/openclaw-id.test-support.js";
import { createTokenBindingPublisher } from "./openclaw-id/service-token-bindings.js";
import { resolveDeviceSignaturePayloadVersion } from "./server/ws-connection/handshake-auth-helpers.js";

const it = stateTest("hybrid-identity-connect-authority");
afterEach(() => {
  setDeviceTokenBindingOwner(undefined);
  vi.unstubAllEnvs();
});

it("enforces the real reopened authority floor, both signatures and every connect binding", async ({
  state,
}) => {
  state.applyEnv();
  vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "1");
  const store = { read: readStoredClaw, write: writeStoredClaw };
  const claw = await linkedClaw(store);
  const ml = ephemeralMlDsa87();
  const devicePub = formatEd25519PublicKey(claw.device.publicKey);
  const admission = { connectionId: "connect-boundary-test", assertCurrent() {} };
  const prepared = await claw.authority.prepareIdentityUpgrade(
    { devicePub, mlDsaPublicKey: bytesToBase64url(ml.publicKey), operationId: "a".repeat(32) },
    admission,
  );
  const signed = (body: HybridIdentityMembershipBody) =>
    signedHybridIdentity({
      type: "MembershipChange",
      body,
      ed: claw.device,
      ml: ml.privateKey,
      mlPublicKey: ml.publicKey,
    });
  expect(
    await claw.authority.submit(await signed(prepared.body), "local_operator", admission),
  ).toMatchObject({ ok: true });
  await closeOpenClawStateDatabaseAsync();
  const owner = createOpenClawIdAuthority(store);
  await owner.load();
  const publisher = createTokenBindingPublisher({
    authority: async () => owner,
    log: { warn() {} },
    closed: () => false,
  });
  await publisher.loadAtStart();
  const connect: ConnectParams = {
    minProtocol: 3,
    maxProtocol: 3,
    client: { id: "gateway-client", version: "test", platform: "linux", mode: "backend" },
    auth: { token: "isolated-test-token" },
    role: "operator",
    scopes: ["operator.admin"],
    device: {
      id: createHash("sha256").update(claw.device.publicKey).digest("hex"),
      publicKey: bytesToBase64url(claw.device.publicKey),
      signature: "",
      signedAt: Date.now(),
      nonce: "actual-boundary-test-challenge",
    },
  };
  const facts = { host: "127.0.0.1:18789", role: "operator", scopes: ["operator.admin"] };
  connect.device!.signature = bytesToBase64url(
    await claw.device.sign(
      utf8(
        buildDeviceAuthPayloadV3({
          deviceId: connect.device!.id,
          clientId: connect.client.id,
          clientMode: connect.client.mode,
          role: facts.role,
          scopes: facts.scopes,
          signedAtMs: connect.device!.signedAt,
          token: connect.auth!.token,
          nonce: connect.device!.nonce,
          platform: connect.client.platform,
        }),
      ),
    ),
  );
  expect(
    resolveDeviceSignaturePayloadVersion({
      device: connect.device!,
      connectParams: connect,
      role: facts.role,
      scopes: facts.scopes,
      signedAtMs: connect.device!.signedAt,
      nonce: connect.device!.nonce,
    }),
  ).toBe("v3");
  const legacy = await prepareGatewayIdentityProfile(connect, facts);
  expect(legacy?.version).toBeUndefined();
  const now = Math.floor(Date.now() / 1000);
  const cert = await signStatement(
    "OwnerDeviceCert",
    { ...claw.cert.body, issued_at: now },
    claw.root,
  );
  const recovery = await signStatement(
    "MembershipChange",
    { claw_id: claw.clawId, seq: 3, target: { op: "add_owner_device", cert }, issued_at: now },
    claw.root,
  );
  expect(await owner.submit(recovery, "local_operator", admission)).toMatchObject({ ok: true });
  const observed = await owner.identityUpgradeStatus(devicePub, admission);
  const floor: HybridIdentityMembershipBody = {
    ...prepared.body,
    seq: 4,
    issued_at: now,
    target: {
      ...prepared.body.target,
      op: "set_identity_floor",
      operation_id: "b".repeat(32),
      recovery_source_digest: observed.binding!.recovery!.source_digest,
    },
  };
  expect(await owner.submit(await signed(floor), "local_operator", admission)).toMatchObject({
    ok: true,
  });
  expect(() => legacy?.assertCurrent()).toThrow("hybrid identity device-auth is required");
  expect(await prepareGatewayIdentityProfile(connect, facts)).toBeNull();
  const body = await buildGatewayHybridIdentityBody(connect, { ...facts, clawId: claw.clawId });
  connect.device!.hybridIdentity = await signedHybridIdentity({
    type: "device-auth",
    version: 4,
    body,
    ed: claw.device,
    ml: ml.privateKey,
    mlPublicKey: ml.publicKey,
  });
  const accepted = await prepareGatewayIdentityProfile(connect, facts);
  expect(accepted?.version).toBe("v4");
  for (const changed of [
    { ...facts, host: "redirected.invalid" },
    { ...facts, origin: "https://attacker.invalid" },
    { ...facts, role: "node" },
    { ...facts, scopes: [] },
  ]) {
    expect(await prepareGatewayIdentityProfile(connect, changed)).toBeNull();
  }
  expect(
    await prepareGatewayIdentityProfile({ ...connect, auth: { token: "changed" } }, facts),
  ).toBeNull();
  expect(
    await prepareGatewayIdentityProfile(
      { ...connect, device: { ...connect.device!, nonce: "replayed" } },
      facts,
    ),
  ).toBeNull();
  vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "0");
  expect(
    await prepareGatewayIdentityProfile(
      { ...connect, device: { ...connect.device!, hybridIdentity: undefined } },
      facts,
    ),
  ).toBeNull();
  expect((await prepareGatewayIdentityProfile(connect, facts))?.version).toBe("v4");
  const revoke = await signStatement(
    "Revocation",
    {
      claw_id: claw.clawId,
      seq: 4,
      target_fp: await fingerprint(devicePub),
      target_kind: "owner_device",
      reason: "test",
      root_epoch: 1,
      issued_at: now,
    },
    claw.root,
  );
  expect(await owner.submit(revoke, "local_operator")).toMatchObject({ ok: true });
  expect(() => accepted?.assertCurrent()).toThrow("binding changed");
  expect(await prepareGatewayIdentityProfile(connect, facts)).toBeNull();
});

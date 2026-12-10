import { describe, expect, it } from "vitest";
import {
  hybridIdentityPlanDigest,
  hybridIdentitySigners,
  canonicalize,
  parseHybridIdentityStatement,
  submitStatement,
  type AuthorityState,
  type HybridIdentityMembershipBody,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { buildWorld, WORLD_NOW } from "../../../packages/openclaw-id-protocol/src/testing/world.js";
import { verifyMlDsa87 } from "../../infra/ml-dsa-87.js";
import { ephemeralMlDsa87, signedHybridIdentity } from "./hybrid-identity.test-support.js";

async function fixture() {
  const world = await buildWorld();
  const ml = ephemeralMlDsa87();
  const signers = await hybridIdentitySigners(world.device1.signer.publicKey, ml.publicKey);
  const context = {
    channel: "tunnel" as const,
    now: WORLD_NOW,
    hybridIdentity: {
      verify: verifyMlDsa87,
      storeId: "a".repeat(96),
      admissionDigest: "b".repeat(96),
    },
  };
  const fields = {
    claw_id: world.state.claw_id,
    root_pub: world.rootPub,
    seq: world.state.seq + 1,
    device_pub: world.device1.pub,
    operation_id: "c".repeat(32),
    signers,
    store_id: context.hybridIdentity.storeId,
    admission_digest: context.hybridIdentity.admissionDigest,
  };
  const body: HybridIdentityMembershipBody = {
    claw_id: fields.claw_id,
    seq: fields.seq,
    issued_at: WORLD_NOW,
    target: {
      op: "bind_identity_key_set",
      operation_id: fields.operation_id,
      root_pub: fields.root_pub,
      device_pub: fields.device_pub,
      store_id: fields.store_id,
      admission_digest: fields.admission_digest,
      plan_digest: await hybridIdentityPlanDigest(fields),
    },
  };
  const wire = (next = body, ed = world.device1.signer) =>
    signedHybridIdentity({
      type: "MembershipChange",
      body: next,
      ed,
      ml: ml.privateKey,
      mlPublicKey: ml.publicKey,
    });
  return { world, ml, body, context, wire };
}

describe("hybrid identity membership envelope", () => {
  it("uses both real signatures, keeps authorization, and commits an operation once", async () => {
    const f = await fixture();
    const wire = await f.wire();
    expect(JSON.parse(wire).profile).toBe("ed25519-ml-dsa-87");
    const result = await submitStatement(f.world.state, wire, f.context);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(result.detail);
    }
    expect(result.state.owner_devices).toEqual(f.world.state.owner_devices);
    expect(result.state.identity_key_sets?.[f.world.device1.pub]?.floor).toBe("legacy1");
    expect(result.state.seq).toBe(f.world.state.seq + 1);
    expect(
      await submitStatement(result.state, wire, {
        ...f.context,
        hybridIdentity: { ...f.context.hybridIdentity, admissionDigest: "d".repeat(96) },
      }),
    ).toMatchObject({ ok: true, state: result.state, events: [] });
    const changed = { ...f.body, issued_at: WORLD_NOW - 1 };
    expect(await submitStatement(result.state, await f.wire(changed), f.context)).toMatchObject({
      ok: false,
      code: "target_mismatch",
    });
    expect(
      await submitStatement(f.world.state, await f.wire(f.body, f.world.mallory.signer), f.context),
    ).toMatchObject({ ok: false, code: "not_an_owner" });
  });

  it("rejects missing, wrong, reordered, noncanonical and redirected signatures without downgrade", async () => {
    const f = await fixture();
    const wire = await f.wire();
    const original = JSON.parse(wire);
    const variants = [
      { ...original, profile: "legacy1" },
      { ...original, profile: "ed25519-ml-dsa-65" },
      { ...original, signatures: original.signatures.slice(0, 1) },
      { ...original, signers: original.signers.toReversed() },
      { ...original, signatures: original.signatures.toReversed() },
      { ...original, extra: true },
      { ...original, body: { ...original.body, seq: original.body.seq + 1 } },
      {
        ...original,
        signatures: original.signatures.map((s: { kid: string; sig: string }, i: number) =>
          i ? s : { kid: s.kid, sig: `${s.sig[0] === "A" ? "B" : "A"}${s.sig.slice(1)}` },
        ),
      },
    ];
    for (const value of variants) {
      expect((await submitStatement(f.world.state, canonicalize(value), f.context)).ok).toBe(false);
    }
    expect(parseHybridIdentityStatement(` ${wire}`).ok).toBe(false);
    expect(parseHybridIdentityStatement(wire.replace('"v":2', '"v":2,"v":2')).ok).toBe(false);
    expect(parseHybridIdentityStatement(" ".repeat(65537)).ok).toBe(false);
    expect(
      await submitStatement(f.world.state, wire, {
        ...f.context,
        hybridIdentity: { ...f.context.hybridIdentity, storeId: "e".repeat(96) },
      }),
    ).toMatchObject({ ok: false, code: "target_mismatch" });
    expect(
      await submitStatement(f.world.state, wire, { channel: "tunnel", now: WORLD_NOW }),
    ).toMatchObject({ ok: false, code: "unsupported" });
  });

  it("requires current genuine recovery evidence before a monotonic principal floor", async () => {
    const f = await fixture();
    const bound = await submitStatement(f.world.state, await f.wire(), f.context);
    if (!bound.ok) {
      throw new Error(bound.detail);
    }
    const floorBody: HybridIdentityMembershipBody = {
      ...f.body,
      seq: bound.state.seq + 1,
      target: {
        ...f.body.target,
        op: "set_identity_floor",
        operation_id: "f".repeat(32),
        recovery_source_digest: "1".repeat(96),
      },
    };
    expect(await submitStatement(bound.state, await f.wire(floorBody), f.context)).toMatchObject({
      ok: false,
      code: "bad_proof",
    });
    // Only this pure-rule negative test models stale evidence; integration tests obtain it
    // from the real reopened authority and root-signed owner recertification.
    const stale: AuthorityState = structuredClone(bound.state);
    stale.identity_key_sets![f.world.device1.pub]!.recovery = {
      binding_seq: bound.state.seq,
      membership_seq: bound.state.seq - 1,
      observed_at: WORLD_NOW,
      plan_digest: f.body.target.plan_digest,
      source_digest: "1".repeat(96),
      store_id: f.context.hybridIdentity.storeId,
    };
    expect(await submitStatement(stale, await f.wire(floorBody), f.context)).toMatchObject({
      ok: false,
      code: "bad_proof",
    });
  });
});

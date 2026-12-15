import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bytesToBase64url,
  canonicalize,
  gatewayKeyId,
  issueOwnerKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87 as provider,
  ownerPublicKey,
  prepareClawBinding,
  proveOwnership,
  randomBytes,
  type BindingRequest,
  type Bytes,
} from "../index.js";

const fresh = () => bytesToBase64url(randomBytes(32));
async function gateway(byte: number) {
  const signer = await provider.derive(new Uint8Array(32).fill(byte));
  return {
    publicKey: bytesToBase64url(signer.publicKey),
    sign: async (message: Bytes) => bytesToBase64url(await signer.sign(message)),
  };
}

async function setup() {
  const host = await gateway(1);
  const issued = await issueOwnerKit(
    { accountId: "acct-a", clawId: "claw-a", generation: "g1" },
    await gatewayKeyId(host.publicKey),
    provider,
  );
  const request = {
    kind: "setup",
    initial: { ...issued.context, hostname: "a.example.test" },
    ownerKey: issued.publicKey,
    gatewayKey: host.publicKey,
    challenge: fresh(),
    audience: "discovery.example.test",
    grantDigest: fresh(),
  } as const;
  const plan = await prepareClawBinding(request);
  const proof = {
    binding: plan.binding,
    owner: await proveOwnership(issued.kit, plan.owner, provider),
    gateway: await host.sign(plan.gateway),
  };
  const text = canonicalize(proof);
  expect(await plan.verify(text, nativeMlDsa87)).toBe(true);
  return { issued, host, request, plan, proof, text };
}

async function upgrade() {
  const prior = await setup();
  const host = await gateway(2);
  const { kit, context } = prior.issued;
  const request = {
    kind: "upgrade",
    current: prior.plan.binding,
    currentDigest: prior.plan.bindingDigest,
    ownerKey: await ownerPublicKey(kit, context, 1, provider),
    gatewayKey: host.publicKey,
    challenge: fresh(),
    audience: prior.request.audience,
    grantDigest: fresh(),
  } as const;
  const plan = await prepareClawBinding(request);
  if (!plan.currentOwner || !plan.currentGateway) {
    throw new Error("Missing current approvals");
  }
  const proof = {
    binding: plan.binding,
    owner: await proveOwnership(kit, plan.owner, provider),
    gateway: await host.sign(plan.gateway),
    currentOwner: await proveOwnership(kit, plan.currentOwner, provider),
    currentGateway: await prior.host.sign(plan.currentGateway),
  };
  return {
    prior,
    host,
    request,
    plan,
    proof,
    currentGateway: plan.currentGateway,
    text: canonicalize(proof),
  };
}

describe("joint v2 binding", () => {
  it("requires independently pinned setup and both initial roles", async () => {
    const { request, plan, proof, text } = await setup();
    expect(plan.binding.revision).toBe(0);
    expect(plan.binding.predecessorDigest).toBeNull();
    expect(plan.bindingDigest).toBe(
      createHash("sha256")
        .update("openclaw/claw-binding/v2\0" + canonicalize(plan.binding))
        .digest("base64url"),
    );
    for (const change of [
      { rootPin: fresh() },
      { generation: "other" },
      { accountId: "other" },
      { clawId: "other" },
    ]) {
      await expect(
        prepareClawBinding({ ...request, initial: { ...request.initial, ...change } }),
      ).rejects.toThrow();
    }
    for (const bad of [
      canonicalize({ ...proof, owner: proof.gateway }),
      canonicalize({ ...proof, gateway: proof.owner }),
      canonicalize({ ...proof, owner: undefined }),
      canonicalize({ ...proof, gateway: undefined }),
      canonicalize({ ...proof, extra: true }),
      text.replace("{", '{"owner":"ignored",'),
      text + "\n",
    ]) {
      expect(await plan.verify(bad, nativeMlDsa87)).toBe(false);
    }
  });

  it("checks the current approvals and both successor keys over the same transition", async () => {
    const { prior, plan, proof, text, request, host, currentGateway } = await upgrade();
    expect(plan.binding).toMatchObject({
      ...prior.issued.context,
      hostname: prior.request.initial.hostname,
      revision: 1,
      keyRevision: 1,
      predecessorDigest: prior.plan.bindingDigest,
      grantDigest: request.grantDigest,
    });
    const independent = await prepareClawBinding(request);
    expect(await independent.verify(text, nativeMlDsa87)).toBe(true);
    for (const field of ["owner", "gateway", "currentOwner", "currentGateway"]) {
      expect(
        await independent.verify(canonicalize({ ...proof, [field]: undefined }), nativeMlDsa87),
      ).toBe(false);
    }
    for (const change of [
      { owner: proof.currentOwner },
      { gateway: proof.currentGateway },
      { currentOwner: proof.currentGateway },
      { currentGateway: proof.currentOwner },
      { currentGateway: await host.sign(currentGateway) },
      { gateway: await prior.host.sign(plan.gateway) },
      { owner: prior.proof.owner },
    ]) {
      expect(await independent.verify(canonicalize({ ...proof, ...change }), nativeMlDsa87)).toBe(
        false,
      );
    }
    expect(
      await independent.verify(text, {
        async verify() {
          throw new Error("unavailable");
        },
      }),
    ).toBe(false);
  });

  it("refuses reset, role changes, moves, stale grants and different predecessor or successor", async () => {
    const { proof, request, plan, prior } = await upgrade();
    for (const change of [
      { generation: "g2" },
      { rootPin: fresh() },
      { clawId: "claw-b" },
      { accountId: "acct-b" },
      { hostname: "b.example.test" },
      { grantDigest: fresh() },
      { revision: 2 },
      { keyRevision: 2 },
      { predecessorDigest: fresh() },
      { kind: "reset" },
      { profile: "other" },
      { role: "member" },
    ]) {
      expect(
        await plan.verify(
          canonicalize({ ...proof, binding: { ...proof.binding, ...change } }),
          nativeMlDsa87,
        ),
      ).toBe(false);
    }
    for (const change of [
      { challenge: fresh() },
      { audience: "other" },
      { grantDigest: fresh() },
      { gatewayKey: (await gateway(3)).publicKey },
    ]) {
      const other = await prepareClawBinding({ ...request, ...change });
      expect(
        await other.verify(canonicalize({ ...proof, binding: other.binding }), nativeMlDsa87),
      ).toBe(false);
    }
    for (const change of [
      { currentDigest: fresh() },
      { current: { ...request.current, grantDigest: fresh() } },
      { gatewayKey: request.ownerKey },
      { ownerKey: request.current.gatewayKey },
      { gatewayKey: request.current.ownerKey },
      { gatewayKey: request.current.gatewayKey, ownerKey: request.current.ownerKey },
    ]) {
      await expect(prepareClawBinding({ ...request, ...change })).rejects.toThrow();
    }
    await expect(
      prepareClawBinding(Object.assign({}, request, { kind: "reset" })),
    ).rejects.toThrow();
    expect(await plan.verify(prior.text, nativeMlDsa87)).toBe(false);
  });

  it("keeps the owner revision for a Gateway-only key rotation but still requires owner approval", async () => {
    const { plan, request, prior, host, text } = await upgrade();
    expect(await plan.verify(text, nativeMlDsa87)).toBe(true);
    const replacement = await gateway(4);
    const rotation: BindingRequest = {
      ...request,
      current: plan.binding,
      currentDigest: plan.bindingDigest,
      gatewayKey: replacement.publicKey,
      challenge: fresh(),
    };
    const next = await prepareClawBinding(rotation);
    expect(next.binding).toMatchObject({
      keyRevision: 1,
      revision: 2,
      rootPin: plan.binding.rootPin,
      predecessorDigest: plan.bindingDigest,
    });
    if (!next.currentOwner || !next.currentGateway) {
      throw new Error("Missing current approvals");
    }
    const proof = {
      binding: next.binding,
      owner: await proveOwnership(prior.issued.kit, next.owner, provider),
      gateway: await replacement.sign(next.gateway),
      currentOwner: await proveOwnership(prior.issued.kit, next.currentOwner, provider),
      currentGateway: await host.sign(next.currentGateway),
    };
    expect(await next.verify(canonicalize(proof), nativeMlDsa87)).toBe(true);
    expect(
      await next.verify(canonicalize({ ...proof, owner: proof.currentOwner }), nativeMlDsa87),
    ).toBe(false);
  });
});

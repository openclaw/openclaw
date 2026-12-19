import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import setupVector from "../../fixtures/v2/grant-publication.json" with { type: "json" };
import unlink from "../../fixtures/v2/lost-host-unlink.json" with { type: "json" };
import {
  bytesToBase64url,
  canonicalize,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  issueClientRecoveryKit,
  prepareGrantSnapshot,
  proveClientRecoveryEnrollment,
  verifyClientRecoveryEnrollment,
  gatewayKeyId,
  issueOwnerKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87 as provider,
  ownerPublicKey,
  prepareClawBinding,
  proveOwnership,
  verifyOwnership,
  randomBytes,
  signGrantPublication,
  signDiscoveryProjection,
  verifyDiscoveryProjection,
  signDiscoveryRoute,
  verifyDiscoveryRoute,
  type IrohEndpointKey,
  verifyGrantPublication,
  utf8,
  type BindingRequest,
  type Bytes,
} from "../index.js";

const fresh = () => bytesToBase64url(randomBytes(32));
async function gateway(byte: number) {
  const signer = await provider.derive(new Uint8Array(32).fill(byte));
  return {
    publicKey: bytesToBase64url(signer.publicKey),
    signPublication: signer.sign.bind(signer),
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
  const ownerRecoveryKey = await clientRecoveryPublicKey(issued.kit, issued.context, provider);
  const member = { ...issued.context, role: "member", accountId: "acct-b" } as const;
  const memberKit = await issueClientRecoveryKit(member);
  const memberRecoveryKey = await clientRecoveryPublicKey(memberKit, member, provider);
  const scopeDigest = fresh();
  const ownerDevice = await createBrowserDevice(nativeMlDsa87);
  const memberDevice = await createBrowserDevice(nativeMlDsa87);
  const nodes = [{ nodeId: "node-a", grantId: "n1", keyId: fresh(), scopeDigest: fresh() }];
  function snapshot(bindingDigest: string | null, memberGrant = "m1") {
    const ownerGrant = {
      grant: { accountId: issued.context.accountId, role: "owner", grantId: "o1", scopeDigest },
      registration: {
        ...issued.context,
        bindingDigest,
        grantId: "o1",
        recoveryKey: ownerRecoveryKey,
      },
      devices: bindingDigest ? [{ keys: ownerDevice.signer.keys, scopeDigest }] : [],
    } as const;
    const memberSubject = {
      grant: { accountId: member.accountId, role: "member", grantId: memberGrant, scopeDigest },
      registration:
        memberGrant === "m1"
          ? { ...member, bindingDigest, grantId: memberGrant, recoveryKey: memberRecoveryKey }
          : null,
      devices: memberGrant === "m1" ? [{ keys: memberDevice.signer.keys, scopeDigest }] : [],
    } as const;
    return prepareGrantSnapshot(
      { ...issued.context, bindingDigest },
      {
        subjects: bindingDigest ? [ownerGrant, memberSubject] : [ownerGrant],
        nodes: bindingDigest ? nodes : [],
      },
    );
  }
  const initial = await snapshot(null);
  expect(initial.recoveryGrant(issued.context.accountId)).toBeNull();
  const request = {
    kind: "setup",
    initial: { ...issued.context, hostname: "a.example.test" },
    ownerKey: issued.publicKey,
    gatewayKey: host.publicKey,
    challenge: fresh(),
    audience: "discovery.example.test",
    grantDigest: initial.grantDigest,
  } as const;
  const plan = await prepareClawBinding(request);
  const proof = {
    binding: plan.binding,
    owner: await proveOwnership(issued.kit, plan.owner, provider),
    gateway: await host.sign(plan.gateway),
  };
  const text = canonicalize(proof);
  expect(await plan.verify(text, nativeMlDsa87)).toBe(true);
  return { issued, host, request, plan, proof, text, snapshot, memberKit };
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
    grantDigest: (await prior.snapshot(prior.plan.bindingDigest)).grantDigest,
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

  it("preserves live grants and registered recovery on the new binding, not after rejoin", async () => {
    const { prior, plan, text, request } = await upgrade();
    expect(await plan.verify(text, nativeMlDsa87)).toBe(true);
    const live = await prior.snapshot(plan.bindingDigest);
    expect(live.grantDigest).not.toBe(prior.plan.binding.grantDigest);
    expect(live.grantDigest).toBe(plan.binding.grantDigest);
    const grant = live.recoveryGrant("acct-b");
    if (!grant) {
      throw new Error("Missing member recovery registration");
    }
    expect(grant.bindingDigest).toBe(plan.bindingDigest);
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const enrollment = await clientRecoveryEnrollmentForRequest({
      method: "kit",
      peerKey: `iroh:${"a".repeat(64)}`,
      ...grant,
      keys: signer.keys,
      operationId: "recovery-a",
      challenge: fresh(),
      expiresAtMs: 123456,
      predecessorDigest: fresh(),
      predecessorRevision: 5,
    });
    const proof = await proveClientRecoveryEnrollment(
      prior.memberKit,
      enrollment,
      signer,
      provider,
    );
    expect(
      await verifyClientRecoveryEnrollment(enrollment, signer.keys, proof, nativeMlDsa87),
    ).toBe(true);
    const changed = await prior.snapshot(prior.plan.bindingDigest, "m2");
    expect(changed.recoveryGrant("acct-b")).toBeNull();
    const revised = await prepareClawBinding({ ...request, grantDigest: changed.grantDigest });
    expect(await revised.verify(text, nativeMlDsa87)).toBe(false);
  });

  it("publishes the same live membership across a verified joint key transition", async () => {
    const { prior, host, plan, text } = await upgrade();
    expect(await plan.verify(text, nativeMlDsa87)).toBe(true);
    const initial = {
      binding: prior.plan.binding,
      bindingDigest: prior.plan.bindingDigest,
      previous: null,
    };
    const first = {
      membershipRevision: 1,
      grantDigest: initial.binding.grantDigest,
      issuedAtMs: 100,
    };
    const setupText = await signGrantPublication(initial, first, prior.host.signPublication);
    const current = {
      ...initial,
      previous: await verifyGrantPublication(initial, setupText, nativeMlDsa87),
    };
    const member = {
      membershipRevision: 2,
      grantDigest: plan.binding.grantDigest,
      issuedAtMs: 200,
    };
    const memberText = await signGrantPublication(current, member, prior.host.signPublication);
    const previous = await verifyGrantPublication(current, memberText, nativeMlDsa87);
    expect(previous).toMatchObject(member);
    const successor = { binding: plan.binding, bindingDigest: plan.bindingDigest, previous };
    const publication = await signGrantPublication(successor, member, host.signPublication);
    expect(await verifyGrantPublication(successor, publication, nativeMlDsa87)).toMatchObject({
      ...member,
      bindingDigest: plan.bindingDigest,
    });
    expect(utf8(JSON.stringify({ binding: text, snapshot: publication })).length).toBeLessThan(
      1024 * 1024,
    );
    const initialRows = { members: [], ownerPeerKeys: [], memberPeerKeys: [], nodePeerKeys: [] };
    const rows = { ...initialRows, members: [{ accountId: "acct-b", role: "operator" }] };
    const setupRows = await signDiscoveryProjection(
      initial,
      setupText,
      initialRows,
      prior.host.signPublication,
      nativeMlDsa87,
    );
    const setupEvidence = await verifyDiscoveryProjection(
      initial,
      setupText,
      setupRows,
      nativeMlDsa87,
    );
    if (!setupEvidence) {
      throw new Error("Missing initial projection");
    }
    const listed = { ...initial, previous: setupEvidence.checkpoint };
    const memberRows = await signDiscoveryProjection(
      listed,
      memberText,
      rows,
      prior.host.signPublication,
      nativeMlDsa87,
    );
    const before = await verifyDiscoveryProjection(listed, memberText, memberRows, nativeMlDsa87);
    if (!before) {
      throw new Error("Missing member projection");
    }
    const transition = { ...successor, previous: before.checkpoint };
    const after = await signDiscoveryProjection(
      transition,
      publication,
      rows,
      host.signPublication,
      nativeMlDsa87,
    );
    expect(
      (await verifyDiscoveryProjection(transition, publication, after, nativeMlDsa87))?.checkpoint
        .projectionDigest,
    ).toBe(before.checkpoint.projectionDigest);
    await expect(
      signDiscoveryProjection(
        transition,
        publication,
        initialRows,
        host.signPublication,
        nativeMlDsa87,
      ),
    ).rejects.toThrow();
    expect(
      await verifyDiscoveryProjection(transition, publication, memberRows, nativeMlDsa87),
    ).toBeNull();
    const endpoint: IrohEndpointKey = `iroh:${"ab".repeat(32)}`;
    const priorRoute = await signDiscoveryRoute(initial, endpoint, prior.host.signPublication);
    const route = await verifyDiscoveryRoute(initial, priorRoute, nativeMlDsa87);
    if (!route) {
      throw new Error("Missing initial route");
    }
    const routeState = {
      binding: plan.binding,
      bindingDigest: plan.bindingDigest,
      previous: route.checkpoint,
    };
    const nextRoute = await signDiscoveryRoute(routeState, endpoint, host.signPublication);
    expect((await verifyDiscoveryRoute(routeState, nextRoute, nativeMlDsa87))?.serverKey).toBe(
      endpoint,
    );
    expect(await verifyDiscoveryRoute(routeState, priorRoute, nativeMlDsa87)).toBeNull();
    const retired = await signGrantPublication(successor, member, prior.host.signPublication);
    expect(await verifyGrantPublication(successor, retired, nativeMlDsa87)).toBeNull();
    expect(
      await verifyGrantPublication({ ...successor, previous: null }, publication, nativeMlDsa87),
    ).toBeNull();
    expect(
      await verifyGrantPublication(
        { ...successor, previous: current.previous },
        publication,
        nativeMlDsa87,
      ),
    ).toBeNull();
    await expect(
      signGrantPublication(successor, { ...member, membershipRevision: 3 }, host.signPublication),
    ).rejects.toThrow();
    await expect(
      signGrantPublication(successor, { ...member, grantDigest: fresh() }, host.signPublication),
    ).rejects.toThrow();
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

describe("v2 lost-host unlink intent", () => {
  it("verifies the public fixture against the exact pinned binding without a live Gateway", async () => {
    const { request, receipt } = setupVector;
    if (request.kind !== "setup" || request.initial.role !== "owner") {
      throw new Error("Expected owner setup vector");
    }
    const setupRequest: BindingRequest = {
      ...request,
      kind: request.kind,
      initial: { ...request.initial, role: request.initial.role },
    };
    const pin = await prepareClawBinding(setupRequest);
    expect(await pin.verify(receipt, nativeMlDsa87)).toBe(true);
    const expected = {
      ...pin.owner,
      intent: "unlink-lost-host",
      audience: unlink.audience,
      challenge: unlink.challenge,
    } as const;
    let digest;
    expect(
      await verifyOwnership(expected, pin.binding.ownerKey, unlink.signature, {
        verify(key, message, signature) {
          digest = createHash("sha256").update(message).digest("base64url");
          return nativeMlDsa87.verify(key, message, signature);
        },
      }),
    ).toBe(true);
    expect(digest).toBe(unlink.transcriptSha256);
    const differentHost = await prepareClawBinding({
      ...setupRequest,
      initial: { ...setupRequest.initial, hostname: "other.example.test" },
    });
    expect(await differentHost.verify(receipt, nativeMlDsa87)).toBe(false);
    for (const change of [
      { bindingDigest: differentHost.bindingDigest },
      { accountId: "other" },
      { clawId: "other" },
      { generation: "other" },
      { rootPin: fresh() },
      { audience: "other" },
      { challenge: fresh() },
      { intent: "prove-ownership" },
      { intent: "accept-reset" },
    ] as const) {
      expect(
        await verifyOwnership(
          { ...expected, ...change },
          pin.binding.ownerKey,
          unlink.signature,
          nativeMlDsa87,
        ),
      ).toBe(false);
    }
    expect(
      await verifyOwnership(expected, pin.binding.gatewayKey, unlink.signature, nativeMlDsa87),
    ).toBe(false);
    expect(await verifyOwnership(expected, pin.binding.ownerKey, undefined, nativeMlDsa87)).toBe(
      false,
    );
  });

  it("keeps a missed transition unverified until joint evidence bridges the exact pin", async () => {
    const { prior, request, plan, text, proof } = await upgrade();
    const intent = {
      intent: "unlink-lost-host",
      audience: request.audience,
      challenge: fresh(),
    } as const;
    const signature = await proveOwnership(
      prior.issued.kit,
      { ...plan.owner, ...intent },
      provider,
    );
    const pinned = prior.plan;
    expect(
      await verifyOwnership(
        { ...pinned.owner, ...intent },
        pinned.binding.ownerKey,
        signature,
        nativeMlDsa87,
      ),
    ).toBe(false);
    const bridge = await prepareClawBinding({
      ...request,
      current: pinned.binding,
      currentDigest: pinned.bindingDigest,
    });
    expect(
      await bridge.verify(canonicalize({ ...proof, currentGateway: undefined }), nativeMlDsa87),
    ).toBe(false);
    expect(await bridge.verify(text, nativeMlDsa87)).toBe(true);
    expect(
      await verifyOwnership(
        { ...bridge.owner, ...intent },
        bridge.binding.ownerKey,
        signature,
        nativeMlDsa87,
      ),
    ).toBe(true);
    const stale = await proveOwnership(prior.issued.kit, { ...pinned.owner, ...intent }, provider);
    expect(
      await verifyOwnership(
        { ...bridge.owner, ...intent },
        bridge.binding.ownerKey,
        stale,
        nativeMlDsa87,
      ),
    ).toBe(false);
  });
});

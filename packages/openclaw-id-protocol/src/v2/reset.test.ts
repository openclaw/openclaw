import { describe, it, expect } from "vitest";
import vector from "../../fixtures/v2/grant-publication.json" with { type: "json" };
import {
  bytesToBase64url,
  canonicalize,
  clientRecoveryPublicKey,
  gatewayKeyId,
  issueOwnerKit,
  nativeMlDsa87 as verifier,
  nativeRecoveryMlDsa87 as provider,
  prepareClawBinding,
  prepareClawReset,
  prepareGrantSnapshot,
  prepareResetSuccessor,
  proveOwnership,
  randomBytes,
  signDiscoveryProjection,
  signDiscoveryRoute,
  signGrantPublication,
  verifyDiscoveryProjection,
  verifyDiscoveryRoute,
  type GrantInventory,
  type IrohEndpointKey,
} from "../index.js";

const fresh = () => bytesToBase64url(randomBytes(32));
const serverKey: IrohEndpointKey = `iroh:${"ab".repeat(32)}`;
const empty = { members: [], ownerPeerKeys: [], memberPeerKeys: [], nodePeerKeys: [] };

async function setup() {
  const { request, receipt } = vector;
  if (request.kind !== "setup" || request.initial.role !== "owner") {
    throw new Error("Expected setup vector");
  }
  const prior = await prepareClawBinding({
    ...request,
    kind: request.kind,
    initial: { ...request.initial, role: request.initial.role },
  });
  expect(await prior.verify(receipt, verifier)).toBe(true);
  const { binding, bindingDigest } = prior;
  const { accountId, clawId, generation, role, rootPin } = binding;
  const old = await provider.derive(new Uint8Array(32).fill(1));
  const initial = { binding, bindingDigest, previous: null };
  const first = await signDiscoveryProjection(
    initial,
    vector.publication,
    empty,
    old.sign.bind(old),
    verifier,
  );
  const confirmed = await verifyDiscoveryProjection(initial, vector.publication, first, verifier);
  const server = await verifyDiscoveryRoute(
    initial,
    await signDiscoveryRoute(initial, serverKey, old.sign.bind(old)),
    verifier,
  );
  if (!confirmed || !server) {
    throw new Error("Missing initial state");
  }
  const live = { binding, bindingDigest, previous: confirmed.checkpoint };
  const oldRecovery = bytesToBase64url((await provider.derive(randomBytes(32))).publicKey);
  const oldDevice = bytesToBase64url((await provider.derive(randomBytes(32))).publicKey);
  const scopeDigest = fresh();
  const inventory: GrantInventory = {
    subjects: [
      {
        grant: { accountId, role, grantId: "old-owner", scopeDigest },
        registration: {
          accountId,
          clawId,
          generation,
          role,
          rootPin,
          bindingDigest,
          grantId: "old-owner",
          recoveryKey: oldRecovery,
        },
        devices: [],
      },
      {
        grant: { accountId: "member", role: "member", grantId: "old-member", scopeDigest },
        registration: null,
        devices: [{ keys: { ed25519: fresh(), mlDsa87: oldDevice }, scopeDigest }],
      },
    ],
    nodes: [{ nodeId: "node", grantId: "old-node", keyId: fresh(), scopeDigest }],
  };
  const snapshot = await prepareGrantSnapshot({ ...binding, bindingDigest }, inventory);
  const publication = await signGrantPublication(
    live,
    {
      grantDigest: snapshot.grantDigest,
      membershipRevision: 2,
      issuedAtMs: confirmed.checkpoint.issuedAtMs + 1,
    },
    old.sign.bind(old),
  );
  const projection = await signDiscoveryProjection(
    live,
    publication,
    { ...empty, members: [{ accountId: "member", role: "operator" }] },
    old.sign.bind(old),
    verifier,
  );
  const listed = await verifyDiscoveryProjection(live, publication, projection, verifier);
  if (!listed) {
    throw new Error("Missing verified predecessor");
  }
  const current = {
    binding,
    bindingDigest,
    checkpoint: listed.checkpoint,
    route: server.checkpoint,
  };
  const host = await provider.derive(randomBytes(32));
  const gatewayKey = bytesToBase64url(host.publicKey);
  const issued = await issueOwnerKit(
    { clawId, accountId, generation: "fresh-generation" },
    await gatewayKeyId(gatewayKey),
    provider,
  );
  const replacement = {
    generation: issued.context.generation,
    rootPin: issued.context.rootPin,
    ownerKey: issued.publicKey,
    gatewayKey,
    grantId: "new-owner",
    scopeDigest: fresh(),
    recoveryKey: await clientRecoveryPublicKey(issued.kit, issued.context, provider),
  };
  const successor = await prepareResetSuccessor(current, inventory, replacement);
  const reset = {
    current,
    successor,
    operationId: "reset-1",
    audience: request.audience,
    challenge: fresh(),
  };
  const plan = await prepareClawReset(reset);
  const state = { binding: plan.binding, bindingDigest: plan.bindingDigest, previous: null };
  const next = await signGrantPublication(
    state,
    {
      grantDigest: successor.grantDigest,
      membershipRevision: 1,
      issuedAtMs: current.checkpoint.issuedAtMs + 1,
    },
    host.sign.bind(host),
  );
  const evidence = {
    publication: next,
    projection: await signDiscoveryProjection(state, next, empty, host.sign.bind(host), verifier),
    route: await signDiscoveryRoute(state, serverKey, host.sign.bind(host)),
  };
  const proof = await plan.prepareProof(evidence, verifier);
  const signatures = {
    binding: plan.binding,
    owner: await proveOwnership(issued.kit, proof.owner, provider),
    gateway: bytesToBase64url(await host.sign(proof.gateway)),
    currentGateway: bytesToBase64url(await old.sign(proof.currentGateway)),
  };
  return {
    current,
    inventory,
    oldRecovery,
    oldDevice,
    issued,
    host,
    replacement,
    reset,
    plan,
    state,
    evidence,
    proof,
    signatures,
    text: canonicalize(signatures),
  };
}

describe("v2 full reset evidence", () => {
  it("requires retiring Gateway continuity and both fresh keys without the old owner kit", async () => {
    const { current, issued, reset, plan, evidence, proof, signatures, text, replacement } =
      await setup();
    const independent = await prepareClawReset(reset);
    const checked = await independent.prepareProof(evidence, verifier);
    expect(checked.resetDigest).toBe(proof.resetDigest);
    expect(await checked.verify(text)).toMatchObject({
      binding: plan.binding,
      bindingDigest: plan.bindingDigest,
      checkpoint: { bindingDigest: plan.bindingDigest, grantDigest: plan.binding.grantDigest },
      route: { bindingDigest: plan.bindingDigest, revision: 0 },
      serverKey,
    });
    expect(plan.binding).toMatchObject({
      ...issued.context,
      hostname: current.binding.hostname,
      revision: 0,
      keyRevision: 0,
      predecessorDigest: null,
    });
    expect(plan.binding.rootPin).not.toBe(current.binding.rootPin);
    expect(plan.binding.generation).not.toBe(current.binding.generation);
    const { accountId, role } = issued.context;
    const { grantId, scopeDigest, recoveryKey } = replacement;
    const registration = {
      ...issued.context,
      bindingDigest: plan.bindingDigest,
      grantId,
      recoveryKey,
    };
    const snapshot = await prepareGrantSnapshot(registration, {
      subjects: [{ grant: { accountId, role, grantId, scopeDigest }, registration, devices: [] }],
      nodes: [],
    });
    expect(snapshot.grantDigest).toBe(plan.binding.grantDigest);
    expect(snapshot.recoveryGrant(accountId)).toMatchObject(registration);
    expect(snapshot.recoveryGrant("member")).toBeNull();
    expect(text).not.toContain(recoveryKey);
    expect(text).not.toContain(grantId);
    for (const field of ["owner", "gateway", "currentGateway"]) {
      expect(await checked.verify(canonicalize({ ...signatures, [field]: undefined }))).toBeNull();
    }
    for (const change of [
      { owner: signatures.gateway },
      { gateway: signatures.currentGateway },
      { currentGateway: signatures.gateway },
      { code: "synthetic" },
      { binding: { ...plan.binding, hostname: "other.example.test" } },
      { binding: { ...plan.binding, clawId: "other" } },
    ]) {
      expect(await checked.verify(canonicalize({ ...signatures, ...change }))).toBeNull();
    }
  });
  it("binds every proof to the same operation and exact predecessor and successor checkpoints", async () => {
    const { reset, current, plan, evidence, proof, signatures, text, state, host } = await setup();
    for (const change of [
      { operationId: "reset-2" },
      { audience: "other" },
      { challenge: fresh() },
      {
        current: { ...current, checkpoint: { ...current.checkpoint, publicationDigest: fresh() } },
      },
      { current: { ...current, route: { ...current.route, routeDigest: fresh() } } },
    ]) {
      const different = await (
        await prepareClawReset({ ...reset, ...change })
      ).prepareProof(evidence, verifier);
      expect(await different.verify(text)).toBeNull();
      const mixed = canonicalize({
        ...signatures,
        gateway: bytesToBase64url(await host.sign(different.gateway)),
      });
      expect(await proof.verify(mixed)).toBeNull();
    }
    const route = await signDiscoveryRoute(state, `iroh:${"cd".repeat(32)}`, host.sign.bind(host));
    expect(
      await (await plan.prepareProof({ ...evidence, route }, verifier)).verify(text),
    ).toBeNull();
    const projection = await signDiscoveryProjection(
      state,
      evidence.publication,
      { ...empty, members: [{ accountId: "member", role: "operator" }] },
      host.sign.bind(host),
      verifier,
    );
    await expect(plan.prepareProof({ ...evidence, projection }, verifier)).rejects.toThrow();
    await expect(
      plan.prepareProof({ ...evidence, publication: vector.publication }, verifier),
    ).rejects.toThrow();
    await expect(plan.prepareProof({ ...evidence, route: "{}" }, verifier)).rejects.toThrow();
  });
  it("rejects stale inventory, reused keys and grant IDs, altered pins and unchanged generations", async () => {
    const { current, inventory, oldDevice, oldRecovery, replacement, reset } = await setup();
    for (const change of [
      { grantId: "old-owner" },
      { grantId: "old-node" },
      { recoveryKey: oldRecovery },
      { recoveryKey: oldDevice },
      { recoveryKey: replacement.ownerKey },
      { gatewayKey: current.binding.gatewayKey },
    ]) {
      await expect(
        prepareResetSuccessor(current, inventory, { ...replacement, ...change }),
      ).rejects.toThrow();
    }
    await expect(
      prepareResetSuccessor(current, { ...inventory, nodes: [] }, replacement),
    ).rejects.toThrow();
    for (const change of [
      { generation: current.binding.generation },
      { rootPin: current.binding.rootPin },
      { rootPin: fresh() },
      { gatewayKey: current.binding.gatewayKey },
      { ownerKey: current.binding.ownerKey },
      { grantDigest: current.checkpoint.grantDigest },
      { accountId: "other" },
    ]) {
      await expect(
        prepareClawReset({ ...reset, successor: { ...reset.successor, ...change } }),
      ).rejects.toThrow();
    }
    await expect(
      prepareClawReset({
        ...reset,
        current: { ...current, binding: { ...current.binding, hostname: "changed.example.test" } },
      }),
    ).rejects.toThrow();
  });
  it("does not accept normal setup or upgrade intent as reset possession", async () => {
    const { plan, reset, host, issued, proof, signatures } = await setup();
    const setupPlan = await prepareClawBinding({
      kind: "setup",
      initial: { ...issued.context, hostname: plan.binding.hostname },
      ownerKey: plan.binding.ownerKey,
      gatewayKey: plan.binding.gatewayKey,
      grantDigest: plan.binding.grantDigest,
      audience: reset.audience,
      challenge: proof.resetDigest,
    });
    const owner = await proveOwnership(issued.kit, setupPlan.owner, provider);
    const gateway = bytesToBase64url(await host.sign(setupPlan.gateway));
    expect(await proof.verify(canonicalize({ ...signatures, owner, gateway }))).toBeNull();
    const upgrade = await proveOwnership(
      issued.kit,
      { ...proof.owner, intent: "accept-signing-keys" },
      provider,
    );
    expect(await proof.verify(canonicalize({ ...signatures, owner: upgrade }))).toBeNull();
    expect(
      await setupPlan.verify(
        canonicalize({
          binding: plan.binding,
          owner: signatures.owner,
          gateway: signatures.gateway,
        }),
        verifier,
      ),
    ).toBe(false);
  });
});

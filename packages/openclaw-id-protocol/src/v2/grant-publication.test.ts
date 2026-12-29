import { describe, expect, it } from "vitest";
import vector from "../../fixtures/v2/grant-publication.json" with { type: "json" };
import {
  MAX_MEMBERS,
  MAX_MEMBER_PEER_KEYS,
  MAX_NODES,
  MAX_OWNER_DEVICES,
  MAX_OWNER_DEVICE_PEER_KEYS,
  signDiscoveryProjection,
  verifyDiscoveryProjection,
  signDiscoveryRoute,
  verifyDiscoveryRoute,
  type DiscoveryProjection,
  type IrohEndpointKey,
  bytesToBase64url,
  canonicalize,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  prepareGrantSnapshot,
  signGrantPublication,
  utf8,
  verifyGrantPublication,
} from "../index.js";

async function fixture() {
  const { request, receipt } = vector;
  if (request.kind !== "setup" || request.initial.role !== "owner") {
    throw new Error("Expected owner setup fixture");
  }
  const plan = await prepareClawBinding({
    ...request,
    kind: request.kind,
    initial: { ...request.initial, role: request.initial.role },
  });
  expect(await plan.verify(receipt, nativeMlDsa87)).toBe(true);
  const initial = { binding: plan.binding, bindingDigest: plan.bindingDigest, previous: null };
  const previous = await verifyGrantPublication(initial, vector.publication, nativeMlDsa87);
  expect(previous).toEqual(vector.checkpoint);
  if (!previous) {
    throw new Error("Expected verified checkpoint");
  }
  const gateway = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(1));
  return { initial, current: { ...initial, previous }, sign: gateway.sign.bind(gateway) };
}

function field(index: number, size = 32) {
  const value = new Uint8Array(size);
  new DataView(value.buffer).setUint32(0, index);
  return bytesToBase64url(value);
}

describe("v2 grant publication", () => {
  it("verifies the portable fixture, later refresh and chained membership change", async () => {
    const { current, sign } = await fixture();
    const { issuedAtMs, grantDigest, membershipRevision } = current.previous;
    const refresh = { issuedAtMs: issuedAtMs + 1, grantDigest, membershipRevision };
    const text = await signGrantPublication(current, refresh, sign);
    const previous = await verifyGrantPublication(current, text, nativeMlDsa87);
    expect(previous).toMatchObject(refresh);
    const state = { ...current, previous };
    expect(await verifyGrantPublication(state, text, nativeMlDsa87)).toBeNull();
    const update = {
      issuedAtMs: issuedAtMs + 2,
      grantDigest: field(9),
      membershipRevision: membershipRevision + 1,
    };
    const changed = await signGrantPublication(state, update, sign);
    expect(await verifyGrantPublication(state, changed, nativeMlDsa87)).toMatchObject(update);
    expect(await verifyGrantPublication(current, changed, nativeMlDsa87)).toBeNull();
    const fork = await signGrantPublication(current, { ...update, grantDigest: field(10) }, sign);
    expect(await verifyGrantPublication(state, fork, nativeMlDsa87)).toBeNull();
  });

  it("refuses valid signatures over rollback, same-revision conflict and stale time", async () => {
    const { current, sign } = await fixture();
    const { membershipRevision, grantDigest, issuedAtMs, publicationDigest } = current.previous;
    for (const change of [
      { membershipRevision: 0 },
      { membershipRevision: 2, issuedAtMs: issuedAtMs - 1 },
      { grantDigest: field(7) },
      { issuedAtMs },
      { membershipRevision: 1.5 },
      { membershipRevision: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const values = { membershipRevision, grantDigest, issuedAtMs: issuedAtMs + 1, ...change };
      await expect(signGrantPublication(current, values, sign)).rejects.toThrow();
      const body = {
        v: 2,
        kind: "grant-publication",
        profile: "ML-DSA-87",
        bindingDigest: current.bindingDigest,
        predecessorDigest: publicationDigest,
        ...values,
      };
      const signature = bytesToBase64url(
        await sign(utf8("openclaw/grant-publication/v2\0" + canonicalize(body))),
      );
      expect(
        await verifyGrantPublication(current, canonicalize({ ...body, signature }), nativeMlDsa87),
      ).toBeNull();
    }
  });

  it("requires an authenticated binding, its Gateway and exact canonical evidence", async () => {
    const { initial } = await fixture();
    const owner = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(2));
    const wrong = await signGrantPublication(initial, vector.checkpoint, owner.sign.bind(owner));
    for (const text of [
      wrong,
      vector.publication.replace("ML-DSA-87", "other"),
      vector.publication.replace("{", '{"v":2,'),
      vector.publication.replace("{", '{"devices":[],'),
      vector.publication + "\n",
      " ".repeat(8193),
    ]) {
      expect(await verifyGrantPublication(initial, text, nativeMlDsa87)).toBeNull();
    }
    for (const state of [
      { ...initial, bindingDigest: field(4) },
      { ...initial, binding: { ...initial.binding, gatewayKey: initial.binding.ownerKey } },
    ]) {
      expect(await verifyGrantPublication(state, vector.publication, nativeMlDsa87)).toBeNull();
    }
    expect(
      await verifyGrantPublication(initial, vector.publication, {
        async verify() {
          throw new Error("unavailable");
        },
      }),
    ).toBeNull();
  });

  it("keeps the complete maximum inventory local and publishes a fixed-size commitment", async () => {
    const { current, sign } = await fixture();
    const { clawId, generation, rootPin, accountId } = current.binding;
    const context = {
      clawId,
      generation,
      rootPin,
      accountId,
      role: "owner",
      bindingDigest: current.bindingDigest,
    } as const;
    const longId = (value: string) => value.padEnd(256, "\u0001");
    let index = 1;
    const key = (size = 32) => field(index++, size);
    const subjects = Array.from({ length: MAX_MEMBERS + 1 }, (_, i) => {
      const role: "owner" | "member" = i === 0 ? "owner" : "member";
      const subject = {
        role,
        accountId: i === 0 ? accountId : longId(`member-${i}`),
        grantId: longId(`grant-${i}`),
      };
      const scopeDigest = key();
      return {
        grant: { ...subject, scopeDigest },
        registration: { ...context, ...subject, recoveryKey: key(2592) },
        devices: Array.from({ length: i === 0 ? MAX_OWNER_DEVICES : MAX_MEMBER_PEER_KEYS }, () => ({
          keys: { ed25519: key(), mlDsa87: key(2592) },
          scopeDigest,
        })),
      };
    });
    expect([MAX_MEMBERS, MAX_MEMBER_PEER_KEYS]).toEqual([256, 10]);
    const nodes = Array.from({ length: MAX_NODES }, (_, i) => ({
      nodeId: longId(`node-${i}`),
      grantId: longId(`node-grant-${i}`),
      scopeDigest: key(),
      keyId: key(),
    }));
    const snapshot = await prepareGrantSnapshot(context, { subjects, nodes });
    expect(utf8(snapshot.text).length).toBeGreaterThan(9 * 1024 * 1024);
    const update = {
      grantDigest: snapshot.grantDigest,
      membershipRevision: Number.MAX_SAFE_INTEGER,
      issuedAtMs: Number.MAX_SAFE_INTEGER,
    };
    const text = await signGrantPublication(current, update, sign);
    expect(await verifyGrantPublication(current, text, nativeMlDsa87)).toMatchObject(update);
    expect(utf8(text).length).toBe(6497);
    expect(utf8(JSON.stringify({ snapshot: text })).length).toBeLessThan(80 * 1024);
    expect(utf8(JSON.stringify({ binding: vector.receipt, snapshot: text })).length).toBeLessThan(
      1024 * 1024,
    );
    expect(Object.keys(JSON.parse(text))).toEqual([
      "bindingDigest",
      "grantDigest",
      "issuedAtMs",
      "kind",
      "membershipRevision",
      "predecessorDigest",
      "profile",
      "signature",
      "v",
    ]);
  });
});

function endpoint(n: number): IrohEndpointKey {
  return `iroh:${n.toString(16).padStart(64, "0")}`;
}
const listing: DiscoveryProjection = {
  members: [
    { accountId: "z", role: "operator" },
    { accountId: " a ", role: "custom_role" },
  ],
  ownerPeerKeys: [endpoint(2), endpoint(1)],
  memberPeerKeys: [],
  nodePeerKeys: [endpoint(3)],
};

describe("v2 Discovery listing and relay evidence", () => {
  it("retains opaque members with no peers and keeps refreshes on the same rows", async () => {
    const { initial, sign } = await fixture();
    const text = await signDiscoveryProjection(
      initial,
      vector.publication,
      listing,
      sign,
      nativeMlDsa87,
    );
    const first = await verifyDiscoveryProjection(initial, vector.publication, text, nativeMlDsa87);
    expect(first?.projection).toEqual({
      ...listing,
      members: listing.members.toReversed(),
      ownerPeerKeys: listing.ownerPeerKeys.toReversed(),
    });
    if (!first) {
      throw new Error("Expected verified projection");
    }
    const state = { ...initial, previous: first.checkpoint };
    const refresh = await signGrantPublication(
      state,
      { ...first.checkpoint, issuedAtMs: first.checkpoint.issuedAtMs + 1 },
      sign,
    );
    const refreshed = await signDiscoveryProjection(
      state,
      refresh,
      first.projection,
      sign,
      nativeMlDsa87,
    );
    expect(
      (await verifyDiscoveryProjection(state, refresh, refreshed, nativeMlDsa87))?.checkpoint
        .projectionDigest,
    ).toBe(first.checkpoint.projectionDigest);
    await expect(
      signDiscoveryProjection(
        state,
        refresh,
        { ...listing, memberPeerKeys: [endpoint(4)] },
        sign,
        nativeMlDsa87,
      ),
    ).rejects.toThrow();
    expect(await verifyDiscoveryProjection(state, refresh, text, nativeMlDsa87)).toBeNull();
    expect(
      await verifyDiscoveryProjection(state, vector.publication, text, nativeMlDsa87),
    ).toBeNull();
    const changed = { ...listing, memberPeerKeys: [endpoint(4)] };
    const wrong = await signDiscoveryProjection(
      initial,
      vector.publication,
      changed,
      sign,
      nativeMlDsa87,
    );
    expect(await verifyDiscoveryProjection(state, refresh, wrong, nativeMlDsa87)).toBeNull();
    const different = await signGrantPublication(
      state,
      { ...first.checkpoint, issuedAtMs: first.checkpoint.issuedAtMs + 2 },
      sign,
    );
    expect(await verifyDiscoveryProjection(state, different, refreshed, nativeMlDsa87)).toBeNull();
  });

  it("refuses mismatched signatures, duplicate keys, invalid roles and extra authority", async () => {
    const { initial, sign } = await fixture();
    const proof = await signDiscoveryProjection(
      initial,
      vector.publication,
      listing,
      sign,
      nativeMlDsa87,
    );
    const other = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(2));
    const wrong = await signDiscoveryProjection(
      initial,
      vector.publication,
      listing,
      other.sign.bind(other),
      nativeMlDsa87,
    );
    for (const text of [
      wrong,
      proof.replace("custom_role", "operator"),
      proof.replace(endpoint(1), endpoint(9)),
      proof.replace("{", '{"v":2,'),
      proof + "\n",
      proof.replace("discovery-projection", "discovery-route"),
    ]) {
      expect(
        await verifyDiscoveryProjection(initial, vector.publication, text, nativeMlDsa87),
      ).toBeNull();
    }
    for (const change of [
      { members: [...listing.members, ...listing.members] },
      { members: [{ accountId: initial.binding.accountId, role: "operator" }] },
      { members: [{ accountId: "a", role: "INVALID" }] },
      { members: [{ accountId: "a", role: "operator", peerKeys: [endpoint(1)] }] },
      { members: [{ accountId: "a", role: "operator", grantId: "g" }] },
      { members: [], memberPeerKeys: [endpoint(9)] },
      { nodePeerKeys: [endpoint(1)] },
      { ownerPeerKeys: [endpoint(5), endpoint(5)] },
      { serverKey: endpoint(8) },
      { recoveryKey: "forbidden" },
      { scopeDigest: field(1) },
    ]) {
      await expect(
        signDiscoveryProjection(
          initial,
          vector.publication,
          { ...listing, ...change },
          sign,
          nativeMlDsa87,
        ),
      ).rejects.toThrow();
    }
  });

  it("authenticates the server route separately and refuses replay and node substitution", async () => {
    const { initial, sign } = await fixture();
    const first = await signDiscoveryRoute(initial, endpoint(11), sign);
    const route = await verifyDiscoveryRoute(initial, first, nativeMlDsa87);
    if (!route) {
      throw new Error("Expected verified server route");
    }
    expect(route.checkpoint.revision).toBe(0);
    const other = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(2));
    const wrong = await signDiscoveryRoute(initial, endpoint(11), other.sign.bind(other));
    expect(await verifyDiscoveryRoute(initial, wrong, nativeMlDsa87)).toBeNull();
    const state = { ...initial, previous: route.checkpoint };
    const next = await signDiscoveryRoute(state, endpoint(12), sign);
    const conflict = await signDiscoveryRoute(state, endpoint(13), sign);
    const updated = await verifyDiscoveryRoute(state, next, nativeMlDsa87);
    if (!updated) {
      throw new Error("Expected verified replacement route");
    }
    expect(updated).toMatchObject({ serverKey: endpoint(12), checkpoint: { revision: 1 } });
    expect(
      await verifyDiscoveryRoute(
        { ...initial, previous: updated.checkpoint },
        conflict,
        nativeMlDsa87,
      ),
    ).toBeNull();
    for (const text of [
      first,
      next.replace(endpoint(12), endpoint(3)),
      next.replace('"revision":1', '"revision":2'),
      vector.publication,
    ]) {
      expect(await verifyDiscoveryRoute(state, text, nativeMlDsa87)).toBeNull();
    }
    expect(
      await verifyDiscoveryRoute({ ...state, bindingDigest: field(0) }, next, nativeMlDsa87),
    ).toBeNull();
  });

  it("fits the Discovery snapshot budget with every ID code unit escaped and all peer sets full", async () => {
    const { initial, sign } = await fixture();
    let index = 0;
    const peers = (count: number) => Array.from({ length: count }, () => endpoint(++index));
    const projection = {
      members: Array.from({ length: MAX_MEMBERS }, (_, i) => ({
        accountId: String.fromCharCode(14 + (i >> 4), 14 + (i & 15)).padEnd(256, "\u0001"),
        role: "a".repeat(64),
      })),
      ownerPeerKeys: peers(MAX_OWNER_DEVICES * MAX_OWNER_DEVICE_PEER_KEYS),
      memberPeerKeys: peers(MAX_MEMBERS * MAX_MEMBER_PEER_KEYS),
      nodePeerKeys: peers(MAX_NODES),
    };
    const text = await signDiscoveryProjection(
      initial,
      vector.publication,
      projection,
      sign,
      nativeMlDsa87,
    );
    expect(
      (await verifyDiscoveryProjection(initial, vector.publication, text, nativeMlDsa87))
        ?.projection,
    ).toEqual(projection);
    const route = await signDiscoveryRoute(initial, endpoint(++index), sign);
    const size = utf8(
      JSON.stringify({
        binding: vector.receipt,
        publication: vector.publication,
        projection: text,
        route,
      }),
    ).length;
    expect(utf8(text).length).toBe(640142);
    expect(size).toBe(746476);
    expect(size).toBeLessThan(1024 * 1024);
    await expect(
      signDiscoveryProjection(
        initial,
        vector.publication,
        { ...projection, memberPeerKeys: [...projection.memberPeerKeys, endpoint(++index)] },
        sign,
        nativeMlDsa87,
      ),
    ).rejects.toThrow();
  });
});

import { describe, expect, it } from "vitest";
import vector from "../../fixtures/v2/grant-publication.json" with { type: "json" };
import {
  MAX_MEMBERS,
  MAX_MEMBER_PEER_KEYS,
  MAX_NODES,
  MAX_OWNER_DEVICES,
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
  return { initial, current: { ...initial, previous }, sign: gateway.sign };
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
    const wrong = await signGrantPublication(initial, vector.checkpoint, owner.sign);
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

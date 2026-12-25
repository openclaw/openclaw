import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bytesToBase64url, prepareGrantSnapshot } from "../index.js";

const field = (value: number, size = 32) => bytesToBase64url(new Uint8Array(size).fill(value));
const context = {
  clawId: "claw",
  generation: "g1",
  accountId: "owner",
  role: "owner",
  rootPin: field(1),
  bindingDigest: field(2),
} as const;
function device(value: number) {
  return { keys: { ed25519: field(value), mlDsa87: field(value, 2592) }, scopeDigest: field(3) };
}
const owner = {
  grant: { accountId: "owner", grantId: "owner-1", role: "owner", scopeDigest: field(3) },
  registration: { ...context, grantId: "owner-1", recoveryKey: field(4, 2592) },
  devices: [device(6), device(5)],
} as const;
const member = {
  grant: { accountId: "member", grantId: "member-1", role: "member", scopeDigest: field(7) },
  registration: null,
  devices: [],
} as const;
function node(i: number) {
  return {
    nodeId: `node-${i}`,
    grantId: `n-${i}`,
    keyId: field(i + 7),
    scopeDigest: field(10),
  };
}
const nodes = [node(1), node(2)];
const inventory = { subjects: [owner, member], nodes };

describe("canonical v2 grants", () => {
  it("orders every set independently of insertion order and keeps members without kits", async () => {
    const snapshot = await prepareGrantSnapshot(context, inventory);
    const reordered = await prepareGrantSnapshot(context, {
      subjects: [member, { ...owner, devices: owner.devices.toReversed() }],
      nodes: nodes.toReversed(),
    });
    expect(reordered.text).toBe(snapshot.text);
    expect(snapshot.grantDigest).toBe(
      createHash("sha256")
        .update("openclaw/grant-snapshot/v2\0" + snapshot.text)
        .digest("base64url"),
    );
    expect(snapshot.recoveryGrant("member")).toBeNull();
    expect(snapshot.recoveryGrant("node-1")).toBeNull();
    expect(snapshot.text).not.toContain("bindingDigest");
    expect(snapshot.grantDigest).toBe("AY2nCwCrzunXRRX2q2e6fHv0B_9kIQtgDRgE3JlbE58");
  });
  it("commits each grant, device, node, scope and registration and separates resets", async () => {
    const original = await prepareGrantSnapshot(context, inventory);
    for (const changed of [
      { subjects: [owner], nodes },
      {
        subjects: [owner, { ...member, grant: { ...member.grant, scopeDigest: field(11) } }],
        nodes,
      },
      { subjects: [{ ...owner, devices: [device(5)] }, member], nodes },
      {
        subjects: [
          { ...owner, devices: [device(5), { ...device(6), scopeDigest: field(11) }] },
          member,
        ],
        nodes,
      },
      {
        subjects: [
          { ...owner, registration: { ...owner.registration, recoveryKey: field(12, 2592) } },
          member,
        ],
        nodes,
      },
      { ...inventory, nodes: [] },
      { ...inventory, nodes: [{ ...node(1), scopeDigest: field(12) }, node(2)] },
      {
        ...inventory,
        nodes: [{ ...node(1), keyId: field(12) }, node(2)],
      },
    ]) {
      expect((await prepareGrantSnapshot(context, changed)).grantDigest).not.toBe(
        original.grantDigest,
      );
    }
    const reset = { ...context, generation: "g2", rootPin: field(20), bindingDigest: null };
    await expect(prepareGrantSnapshot(reset, inventory)).rejects.toThrow();
    const replacement = await prepareGrantSnapshot(reset, {
      subjects: [
        {
          grant: { ...owner.grant, grantId: "owner-2" },
          registration: { ...reset, grantId: "owner-2", recoveryKey: field(21, 2592) },
          devices: [],
        },
      ],
      nodes: [],
    });
    expect(replacement.grantDigest).not.toBe(original.grantDigest);
  });
  it("rejects ambiguous identities, cross-role keys, stale registration and unknown fields", async () => {
    for (const bad of [
      { subjects: [member], nodes },
      { subjects: [owner, owner], nodes },
      {
        subjects: [owner, { ...member, grant: { ...member.grant, role: "owner" as const } }],
        nodes,
      },
      { subjects: [owner, { ...member, grant: { ...member.grant, grantId: "owner-1" } }], nodes },
      { subjects: [{ ...owner, registration: null }], nodes },
      {
        subjects: [{ ...owner, registration: { ...owner.registration, bindingDigest: field(13) } }],
        nodes,
      },
      { subjects: [{ ...owner, registration: { ...owner.registration, grantId: "old" } }], nodes },
      { subjects: [{ ...owner, devices: [device(4)] }], nodes },
      { subjects: [owner, { ...member, devices: [device(5)] }], nodes },
      { subjects: [{ ...owner, grant: { ...owner.grant, scopeDigest: "bad" } }], nodes },
      { ...inventory, nodes: nodes.concat(nodes) },
      { ...inventory, nodes: [{ ...node(1), grantId: "owner-1" }] },
      {
        ...inventory,
        nodes: [{ ...node(1), role: "owner" }],
      },
      { ...inventory, nodes: [node(1), { ...node(2), keyId: node(1).keyId }] },
      { ...inventory, extra: true },
    ]) {
      await expect(prepareGrantSnapshot(context, bad)).rejects.toThrow();
    }
  });
});

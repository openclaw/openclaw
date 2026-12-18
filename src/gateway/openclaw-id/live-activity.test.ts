import { it, expect } from "vitest";
import {
  formatIrohEndpointKey,
  randomBytes,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { ClientTrust } from "./client-recovery-operations.js";
import { recordLiveActivity, nextLiveExpiry, expireLivePeers } from "./live-activity.js";

it("expires the idle parent and its tools without retiring independent nodes or active members", async () => {
  const windows = { ownerDeviceSeconds: 4000, memberPeerKeySeconds: 4500, nodeSeconds: 5000 };
  const device = (operationId: string) => ({
    operationId,
    peerKey: formatIrohEndpointKey(randomBytes(32)),
    enrolledAtMs: 1000,
    scopeDigest: "scope",
    keys: { ed25519: "ed", mlDsa87: "pq" },
  });
  const binding = { clawId: "claw", generation: "g", rootPin: "pin", bindingDigest: "digest" };
  const owner = device("owner");
  const member = device("member");
  const subject = (role: "owner" | "member", enrolled: typeof owner) => ({
    registration: { ...binding, accountId: role, grantId: role, role, recoveryKey: "kit" },
    devices: [enrolled],
    pending: null,
  });
  const node = (nodeId: string) => ({
    ...device(nodeId),
    nodeId,
    grantId: nodeId,
    keyId: nodeId,
    description: { display_name: nodeId, platform: "linux", commands: [], caps: [] },
  });
  const standalone = node("standalone");
  const accessory = { ...node("tools"), parentPeerKey: owner.peerKey };
  const trust: ClientTrust = {
    binding,
    publicBinding: null,
    revision: 4,
    digest: "digest",
    subjects: [
      subject("owner", owner),
      { ...subject("member", member), member: { role: "viewer", scopeDigest: "scope" } },
    ],
    nodes: [accessory, standalone],
    notices: [],
  };
  const active = recordLiveActivity(trust, member.peerKey, 4000)!;
  expect(active.revision).toBe(4);
  expect(recordLiveActivity(active, member.peerKey, 4001)).toBeNull();
  expect(nextLiveExpiry(active, windows)).toBe(4002);
  expect(await expireLivePeers(active, windows, 4001)).toBeNull();
  const next = await expireLivePeers(active, windows, 4002);
  expect(next?.revision).toBe(5);
  expect(next?.subjects[0]?.devices).toEqual([]);
  expect(next?.subjects[1]?.devices).toEqual([member]);
  expect(next?.nodes).toEqual([standalone]);
  expect(nextLiveExpiry(next!, windows)).toBe(5002);
});

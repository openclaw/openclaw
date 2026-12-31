import {
  LAST_SEEN_RESOLUTION_SECONDS,
  type InactivityWindows,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { advance } from "./client-recovery-operations.js";
import type { ClientTrust } from "./client-trust.js";

type Peer = { peerKey: IrohEndpointKey; enrolledAtMs: number };
function seen(trust: ClientTrust, peer: Peer) {
  return Math.max(Math.floor(peer.enrolledAtMs / 1000), trust.activity?.[peer.peerKey] ?? 0);
}
export function recordLiveActivity(trust: ClientTrust, key: IrohEndpointKey, now: number) {
  const peer =
    trust.nodes?.find((n) => n.peerKey === key) ??
    trust.subjects
      .find((s) => s.devices.some((d) => d.peerKey === key))
      ?.devices.find((d) => d.peerKey === key);
  if (!peer || now - seen(trust, peer) < LAST_SEEN_RESOLUTION_SECONDS) {
    return null;
  }
  return { ...trust, activity: { ...trust.activity, [key]: now } };
}
function deadlines(trust: ClientTrust, windows: InactivityWindows) {
  const due = new Map<IrohEndpointKey, number>();
  for (const subject of trust.subjects) {
    const seconds = subject.member ? windows.memberPeerKeySeconds : windows.ownerDeviceSeconds;
    for (const device of subject.devices) {
      due.set(device.peerKey, seen(trust, device) + seconds + 1);
    }
  }
  for (const node of trust.nodes ?? []) {
    due.set(node.peerKey, seen(trust, node) + windows.nodeSeconds + 1);
  }
  return due;
}
export function nextLiveExpiry(trust: ClientTrust, windows: InactivityWindows) {
  const due = deadlines(trust, windows);
  return due.size ? Math.min(...due.values()) : undefined;
}
export async function expireLivePeers(trust: ClientTrust, windows: InactivityWindows, now: number) {
  const gone = new Set<string>();
  for (const [key, due] of deadlines(trust, windows)) {
    if (due <= now) {
      gone.add(key);
    }
  }
  if (!gone.size) {
    return null;
  }
  const subjects = trust.subjects.map((s) =>
    Object.assign({}, s, { devices: s.devices.filter((d) => !gone.has(d.peerKey)) }),
  );
  const nodes =
    trust.nodes?.filter(
      (n) => !gone.has(n.peerKey) && (!n.parentPeerKey || !gone.has(n.parentPeerKey)),
    ) ?? [];
  const next = await advance(trust, trust.binding, subjects, nodes);
  if (next.invites) {
    next.invites = next.invites.filter(
      (i) => i.kind !== "node" || !i.parentPeerKey || !gone.has(i.parentPeerKey),
    );
  }
  return next;
}

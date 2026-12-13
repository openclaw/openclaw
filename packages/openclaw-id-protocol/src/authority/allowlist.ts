import { fingerprint, type IrohEndpointKey, type KeyFingerprint } from "../keys.js";
import type { UnixSeconds } from "../statements/types.js";
import { nodeRemovalEvents, ownerDeviceNodes, withoutNodes } from "./nodes.js";
import type { AuthorityEvent, AuthorityState, MemberRecord, OwnerDeviceRecord } from "./state.js";

export const OWNER_DEVICE_INACTIVITY_SECONDS = 90 * 86400;
export const MEMBER_PEER_KEY_INACTIVITY_SECONDS = 30 * 86400;
export const NODE_INACTIVITY_SECONDS = 30 * 86400;
export const LAST_SEEN_RESOLUTION_SECONDS = 3600;

export type InactivityWindows = {
  ownerDeviceSeconds: number;
  memberPeerKeySeconds: number;
  nodeSeconds: number;
};

/** The default {@link InactivityWindows}. */
export const DEFAULT_INACTIVITY_WINDOWS: InactivityWindows = {
  ownerDeviceSeconds: OWNER_DEVICE_INACTIVITY_SECONDS,
  memberPeerKeySeconds: MEMBER_PEER_KEY_INACTIVITY_SECONDS,
  nodeSeconds: NODE_INACTIVITY_SECONDS,
};

export function ownerDeviceListedSeq(record: OwnerDeviceRecord): number {
  return record.listed_seq ?? 0;
}

export function ownerPeerListedSeq(
  record: OwnerDeviceRecord,
  key: IrohEndpointKey,
): number | undefined {
  const index = record.cert.body.peer_keys.indexOf(key);
  return index < 0 ? undefined : (record.peer_listed_seq?.[index] ?? 0);
}

export function memberPeerListedSeq(
  member: MemberRecord,
  key: IrohEndpointKey,
): number | undefined {
  const index = member.peer_keys.indexOf(key);
  return index < 0 ? undefined : (member.listed_seq?.[index] ?? 0);
}

export function peerKeyListedSeq(state: AuthorityState, key: IrohEndpointKey): number | undefined {
  const seqs = [
    state.nodes[key]?.listed_seq,
    ...Object.values(state.owner_devices).map((record) => ownerPeerListedSeq(record, key)),
    ...Object.values(state.members).map((member) => memberPeerListedSeq(member, key)),
  ].filter((seq): seq is number => seq !== undefined);
  return seqs.length > 0 ? Math.min(...seqs) : undefined;
}

export function approvalDescendants(state: AuthorityState, fp: KeyFingerprint): KeyFingerprint[] {
  if (!state.owner_devices[fp]) {
    return [];
  }
  const found = new Set<KeyFingerprint>([fp]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [candidate, record] of Object.entries(state.owner_devices)) {
      // SAFETY: owner_devices is keyed by KeyFingerprint; Object.entries widens keys to string.
      const child = candidate as KeyFingerprint;
      if (!found.has(child) && record.approved_by !== "root" && found.has(record.approved_by)) {
        found.add(child);
        grew = true;
      }
    }
  }
  return [...found];
}

export async function memberDeviceDescendants(
  member: MemberRecord,
  peer: IrohEndpointKey,
): Promise<IrohEndpointKey[]> {
  if (!member.peer_keys.includes(peer)) {
    return [];
  }
  const fingerprints = new Map(
    await Promise.all(
      member.peer_keys.map(async (key) => {
        const device = member.devices?.[key];
        return [key, device ? await fingerprint(device.device_pub) : undefined] as const;
      }),
    ),
  );
  const found = new Set<IrohEndpointKey>([peer]);
  const approvers = new Set([fingerprints.get(peer)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const key of member.peer_keys) {
      const approval = member.devices?.[key]?.approved_by;
      if (
        !found.has(key) &&
        approval?.kind === "member_device" &&
        approvers.has(approval.device_fp)
      ) {
        found.add(key);
        approvers.add(fingerprints.get(key));
        grew = true;
      }
    }
  }
  return [...found];
}

export function withoutOwnerDevices(
  state: AuthorityState,
  fps: readonly KeyFingerprint[],
): { state: AuthorityState; peers: IrohEndpointKey[]; nodes: IrohEndpointKey[] } {
  const remove = new Set(fps);
  const peers = fps.flatMap((fp) => state.owner_devices[fp]?.cert.body.peer_keys ?? []);
  const owner_devices = Object.fromEntries(
    // SAFETY: owner_devices is keyed by KeyFingerprint; Object.entries widens keys to string.
    Object.entries(state.owner_devices).filter(([fp]) => !remove.has(fp as KeyFingerprint)),
  );
  const invites = Object.fromEntries(
    Object.entries(state.invites).filter(
      ([, invite]) =>
        invite.status !== "open" ||
        invite.created_by === undefined ||
        invite.created_by === "root" ||
        !remove.has(invite.created_by),
    ),
  );
  const node_invites = Object.fromEntries(
    Object.entries(state.node_invites).filter(
      ([, invite]) =>
        invite.status !== "open" || invite.created_by === "root" || !remove.has(invite.created_by),
    ),
  );
  const nodes = ownerDeviceNodes(state, remove);
  return {
    state: withoutNodes({ ...state, owner_devices, invites, node_invites }, nodes),
    peers: [...new Set(peers)],
    nodes,
  };
}

export function withoutMemberPeerKeys(
  state: AuthorityState,
  peers: readonly IrohEndpointKey[],
): AuthorityState {
  const remove = new Set(peers);
  return withoutMemberBrowsers(state, (_account, key) => remove.has(key));
}

export function withoutMemberBrowsers(
  state: AuthorityState,
  drop: (account: string, key: IrohEndpointKey) => boolean,
): AuthorityState {
  const members = Object.fromEntries(
    Object.entries(state.members).map(([account, member]) => {
      const kept = member.peer_keys.flatMap((key, index) =>
        drop(account, key) ? [] : [{ key, seq: member.listed_seq?.[index] ?? 0 }],
      );
      return [
        account,
        {
          ...member,
          peer_keys: kept.map((entry) => entry.key),
          listed_seq: kept.map((entry) => entry.seq),
          ...(member.devices
            ? {
                devices: Object.fromEntries(
                  kept.flatMap(({ key }) => {
                    const device = member.devices?.[key];
                    return device ? [[key, device]] : [];
                  }),
                ),
              }
            : {}),
          last_seen: Object.fromEntries(
            Object.entries(member.last_seen).filter(
              // SAFETY: last_seen is keyed by IrohEndpointKey; Object.entries widens keys to string.
              ([key]) => !drop(account, key as IrohEndpointKey),
            ),
          ),
        } satisfies MemberRecord,
      ];
    }),
  );
  return { ...state, members };
}

export function recordSeen(
  state: AuthorityState,
  peerKey: IrohEndpointKey,
  now: UnixSeconds,
): AuthorityState | null {
  const stale = (seen: UnixSeconds | undefined) =>
    seen === undefined || now - seen >= LAST_SEEN_RESOLUTION_SECONDS;
  let changed = false;
  const owner_devices = Object.fromEntries(
    Object.entries(state.owner_devices).map(([fp, record]) => {
      if (!record.cert.body.peer_keys.includes(peerKey) || !stale(record.last_seen)) {
        return [fp, record];
      }
      changed = true;
      return [fp, { ...record, last_seen: now }];
    }),
  );
  const members = Object.fromEntries(
    Object.entries(state.members).map(([account, member]) => {
      if (!member.peer_keys.includes(peerKey) || !stale(member.last_seen[peerKey])) {
        return [account, member];
      }
      changed = true;
      return [account, { ...member, last_seen: { ...member.last_seen, [peerKey]: now } }];
    }),
  );
  const node = state.nodes[peerKey];
  const nodes =
    node && stale(node.last_seen)
      ? { ...state.nodes, [peerKey]: { ...node, last_seen: now } }
      : state.nodes;
  return changed || nodes !== state.nodes ? { ...state, owner_devices, members, nodes } : null;
}

function memberKeySeen(member: MemberRecord, key: IrohEndpointKey, fallback: UnixSeconds) {
  return member.last_seen[key] ?? fallback;
}

export function dropInactive(
  state: AuthorityState,
  now: UnixSeconds,
  windows: InactivityWindows = DEFAULT_INACTIVITY_WINDOWS,
): { state: AuthorityState; peers: IrohEndpointKey[]; events: AuthorityEvent[] } | null {
  const idleOwners = Object.entries(state.owner_devices)
    .filter(([, record]) => now - record.last_seen > windows.ownerDeviceSeconds)
    // SAFETY: owner_devices is keyed by KeyFingerprint; Object.entries widens keys to string.
    .map(([fp]) => fp as KeyFingerprint);
  const idleKeys = Object.values(state.members).flatMap((member) =>
    member.peer_keys.filter(
      (key) => now - memberKeySeen(member, key, now) > windows.memberPeerKeySeconds,
    ),
  );
  const idleNodes = Object.entries(state.nodes)
    .filter(([, node]) => now - node.last_seen > windows.nodeSeconds)
    // SAFETY: nodes is keyed by IrohEndpointKey; Object.entries widens keys to string.
    .map(([key]) => key as IrohEndpointKey);
  if (idleOwners.length === 0 && idleKeys.length === 0 && idleNodes.length === 0) {
    return null;
  }
  const owners = withoutOwnerDevices(state, idleOwners);
  const nodes = [...new Set([...idleNodes, ...owners.nodes])];
  return {
    state: withoutNodes(withoutMemberPeerKeys(owners.state, idleKeys), nodes),
    peers: [...new Set([...owners.peers, ...idleKeys, ...nodes])],
    events: nodes.length ? nodeRemovalEvents(nodes) : [],
  };
}

export function nextInactivityDrop(
  state: AuthorityState,
  windows: InactivityWindows = DEFAULT_INACTIVITY_WINDOWS,
): UnixSeconds | null {
  const due = [
    ...Object.values(state.nodes).map((node) => node.last_seen + windows.nodeSeconds + 1),
    ...Object.values(state.owner_devices).map(
      (record) => record.last_seen + windows.ownerDeviceSeconds + 1,
    ),
    ...Object.values(state.members).flatMap((member) =>
      member.peer_keys.flatMap((key) => {
        const seen = member.last_seen[key];
        return seen === undefined ? [] : [seen + windows.memberPeerKeySeconds + 1];
      }),
    ),
  ];
  return due.length > 0 ? Math.min(...due) : null;
}

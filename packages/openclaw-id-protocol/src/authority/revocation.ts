import { fingerprint, type IrohEndpointKey, type KeyFingerprint } from "../keys.js";
import type { SignedStatement } from "../statements/types.js";
import {
  approvalDescendants,
  memberPeerListedSeq,
  memberDeviceDescendants,
  ownerDeviceListedSeq,
  ownerPeerListedSeq,
  withoutMemberBrowsers,
  withoutOwnerDevices,
} from "./allowlist.js";
import { withoutNodes } from "./nodes.js";
import { applied, refuse, type AuthorityResult, type AuthorityState } from "./state.js";

type RevocationMatch =
  | { kind: "owner_device"; fp: KeyFingerprint; listedSeq: number }
  | { kind: "node"; key: IrohEndpointKey; listedSeq: number }
  | { kind: "member_browser"; account: string; key: IrohEndpointKey; listedSeq: number };

export async function applyRevocation(
  state: AuthorityState,
  revocation: SignedStatement<"Revocation">,
): Promise<AuthorityResult> {
  const body = revocation.body;
  if (body.claw_id !== state.claw_id) {
    return refuse(state, "wrong_claw", "revocation is for another claw");
  }
  if (body.seq > state.seq) {
    return refuse(state, "seq_conflict", `revocation seq is ahead of the claw's seq ${state.seq}`);
  }
  const matches =
    body.target_kind === "owner_device"
      ? ownerDeviceMatches(state, body.target_fp)
      : await peerKeyMatches(state, body.target_fp);
  const covered = matches.filter((match) => match.listedSeq <= body.seq);
  if (matches.length > 0 && covered.length === 0) {
    return refuse(
      state,
      "seq_conflict",
      `the key was listed again after seq ${body.seq}; sign a new revocation`,
    );
  }
  if (covered.length === 0) {
    return applied(state);
  }
  const devices = new Set(
    covered.flatMap((match) =>
      match.kind === "owner_device" ? approvalDescendants(state, match.fp) : [],
    ),
  );
  const owners = withoutOwnerDevices(state, [...devices]);
  const browsers = (
    await Promise.all(
      covered.flatMap((match) =>
        match.kind === "member_browser"
          ? [
              memberDeviceDescendants(state.members[match.account]!, match.key).then((keys) =>
                keys.map((key) => ({ account: match.account, key })),
              ),
            ]
          : [],
      ),
    )
  ).flat();
  const nodes = [
    ...new Set([
      ...covered.flatMap((match) => (match.kind === "node" ? [match.key] : [])),
      ...owners.nodes,
    ]),
  ];
  const next = withoutMemberBrowsers(owners.state, (account, key) =>
    browsers.some((browser) => browser.account === account && browser.key === key),
  );
  const removed = [
    ...new Set([...owners.peers, ...browsers.map((browser) => browser.key), ...nodes]),
  ];
  return applied(withoutNodes(next, nodes), [
    { type: "disconnect", peer_keys: removed },
    { type: "invalidate_tokens", peer_keys: removed },
    ...(nodes.length ? [{ type: "remove_node_pairings" as const, peer_keys: nodes }] : []),
    { type: "publish_snapshot" },
  ]);
}

function ownerDeviceMatches(state: AuthorityState, target: KeyFingerprint): RevocationMatch[] {
  const record = state.owner_devices[target];
  return record
    ? [{ kind: "owner_device", fp: target, listedSeq: ownerDeviceListedSeq(record) }]
    : [];
}

async function peerKeyMatches(
  state: AuthorityState,
  target: KeyFingerprint,
): Promise<RevocationMatch[]> {
  const matches: RevocationMatch[] = [];
  for (const [fp, record] of Object.entries(state.owner_devices)) {
    for (const key of record.cert.body.peer_keys) {
      if ((await fingerprint(key)) === target) {
        matches.push({
          kind: "owner_device",
          // SAFETY: owner_devices is keyed by KeyFingerprint; Object.entries widens keys to string.
          fp: fp as KeyFingerprint,
          listedSeq: ownerPeerListedSeq(record, key) ?? 0,
        });
      }
    }
  }
  for (const [account, member] of Object.entries(state.members)) {
    for (const key of member.peer_keys) {
      if ((await fingerprint(key)) === target) {
        const listedSeq = memberPeerListedSeq(member, key) ?? 0;
        matches.push({ kind: "member_browser", account, key, listedSeq });
      }
    }
  }
  for (const [key, node] of Object.entries(state.nodes)) {
    // SAFETY: nodes is keyed by IrohEndpointKey; Object.entries widens keys to string.
    const peer = key as IrohEndpointKey;
    if ((await fingerprint(peer)) === target) {
      matches.push({ kind: "node", key: peer, listedSeq: node.listed_seq });
    }
  }
  return matches;
}

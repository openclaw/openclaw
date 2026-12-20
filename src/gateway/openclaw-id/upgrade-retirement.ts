import type {
  AuthorityState,
  MemberRole,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import type { ResetScheduler } from "./client-trust.js";
import { isPendingExpired } from "./invite-expiry.js";
import type { OpenClawIdEffects } from "./service.js";

export type FormerPeople = {
  ownerDevices: { label: string }[];
  members: { accountId: string; label: string; role: MemberRole }[];
  nodes: { name: string }[];
  pendingInvites: number;
};

function predecessor(record: StoredClaw) {
  if (!record.authority || record.authority.claw_id !== record.claw_id) {
    throw new Error("OpenClaw ID upgrade predecessor unavailable");
  }
  return record.authority;
}

function lineage(state: AuthorityState) {
  return { clawId: state.claw_id, rootPub: state.anchor.root_pub };
}

function pendingInvites(state: AuthorityState) {
  const now = Math.floor(Date.now() / 1000);
  return [...Object.values(state.invites), ...Object.values(state.node_invites)].filter((invite) =>
    invite.status === "open"
      ? invite.cap.expires_at > now
      : invite.status === "pending" && !isPendingExpired(invite, now),
  ).length;
}

export function formerPeople(record: StoredClaw): FormerPeople {
  const state = predecessor(record);
  const labels = new Map<string, string>();
  for (const [id, invite] of Object.entries(state.invites)) {
    const report = record.invite_reports?.[id];
    const accountId =
      invite.approved?.account_id ??
      (report?.resolution === "approved" ? report.account_id : undefined);
    if (accountId) {
      labels.set(accountId, report?.display_name || invite.cap.label);
    }
  }
  return {
    ownerDevices: Object.values(state.owner_devices).map(({ cert }) => ({
      label: cert.body.label,
    })),
    members: Object.entries(state.members).map(([accountId, { role }]) => ({
      accountId,
      label: labels.get(accountId) || accountId,
      role,
    })),
    nodes: Object.values(state.nodes).map(({ description, label }) => ({
      name: description.display_name || label,
    })),
    pendingInvites: pendingInvites(state),
  };
}

export async function upgradeImpact(record: StoredClaw, scheduler: ResetScheduler | undefined) {
  const state = predecessor(record);
  return {
    ownerDevices: Object.keys(state.owner_devices).length,
    members: Object.keys(state.members).length,
    nodes: Object.keys(state.nodes).length,
    pendingInvites: pendingInvites(state),
    automations: scheduler?.openClawIdResetImpact?.(lineage(state))?.enabled ?? null,
  };
}

export async function quiescePredecessor(
  record: StoredClaw,
  scheduler: ResetScheduler | undefined,
  effects: OpenClawIdEffects | undefined,
  guard: () => void,
) {
  const state = predecessor(record);
  const peers = new Set([
    ...Object.values(state.owner_devices).flatMap(({ cert }) => cert.body.peer_keys),
    ...Object.values(state.members).flatMap(({ peer_keys }) => peer_keys),
    ...Object.keys(state.nodes),
    ...(record.token_bindings ?? []).map(({ peer_key }) => peer_key),
  ]);
  if (peers.size) {
    if (!effects) {
      throw new Error("OpenClaw ID upgrade removal effects unavailable");
    }
    guard();
    const connections = effects.captureConnections([...peers]);
    if (connections.length) {
      effects.closeConnections(connections);
      if (!effects.cancelRuns) {
        throw new Error("OpenClaw ID run cancellation unavailable");
      }
      await effects.cancelRuns(connections);
    }
  }
  if (!scheduler?.stopOpenClawIdRuns) {
    throw new Error("OpenClaw ID upgrade scheduler unavailable");
  }
  guard();
  await scheduler.stopOpenClawIdRuns(lineage(state));
}

export async function retirePredecessor(
  record: StoredClaw,
  scheduler: ResetScheduler | undefined,
  effects: OpenClawIdEffects | undefined,
  guard: () => void,
  expectedStoreKey: string,
) {
  const state = predecessor(record);
  const nodes = Object.keys(state.nodes);
  const tokens = (record.token_bindings ?? []).map(({ device_id, role, peer_key }) => ({
    deviceId: device_id,
    role,
    peerKey: peer_key,
  }));
  if (nodes.length || tokens.length) {
    if (!effects) {
      throw new Error("OpenClaw ID upgrade removal effects unavailable");
    }
    if (tokens.length) {
      guard();
      const revoked = await effects.revokeDeviceTokens(tokens);
      if (revoked.length !== tokens.length) {
        throw new Error("OpenClaw ID upgrade device token revocation incomplete");
      }
    }
    if (nodes.length) {
      if (!effects.removeNodePairings) {
        throw new Error("OpenClaw ID upgrade node removal unavailable");
      }
      guard();
      await effects.removeNodePairings(nodes);
    }
  }
  if (!scheduler?.prepareStoreKey || !scheduler.suspendOpenClawIdJobs) {
    throw new Error("OpenClaw ID upgrade scheduler unavailable");
  }
  guard();
  const storeKey = await scheduler.prepareStoreKey();
  const assertCurrent = () => {
    guard();
    if (!storeKey || storeKey !== expectedStoreKey || scheduler.getStoreKey?.() !== storeKey) {
      throw new Error("OpenClaw ID upgrade scheduler changed");
    }
  };
  assertCurrent();
  await scheduler.suspendOpenClawIdJobs(lineage(state), assertCurrent);
  assertCurrent();
}

import type {
  AuthorityState,
  MemberRole,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { isMemberRole } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import type { ClientTrust, ResetScheduler } from "./client-trust.js";
import { isPendingExpired } from "./invite-expiry.js";
import type { OpenClawIdMemberProfiles } from "./member-profiles.js";
import type { OpenClawIdEffects } from "./service.js";

export type FormerPeople = {
  ownerDevices: { label: string }[];
  members: { accountId: string; label: string; role: MemberRole | null }[];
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

function remoteOwners(state: AuthorityState) {
  return Object.values(state.owner_devices).filter(({ cert }) => cert.body.peer_keys.length > 0);
}

function memberRole(role: string | null | undefined): MemberRole | null {
  return isMemberRole(role) ? role : null;
}

export async function formerPeople(
  record: StoredClaw,
  readProfiles: OpenClawIdMemberProfiles["read"],
): Promise<FormerPeople> {
  const state = predecessor(record);
  const accountIds = Object.keys(state.members);
  const profiles = accountIds.length ? await readProfiles(accountIds) : undefined;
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
    ownerDevices: remoteOwners(state).map(({ cert }) => ({
      label: cert.body.label,
    })),
    members: accountIds.map((accountId) => ({
      accountId,
      label: profiles?.[accountId]?.displayName || labels.get(accountId) || accountId,
      role: memberRole(profiles?.[accountId]?.effectiveRole),
    })),
    nodes: Object.values(state.nodes).map(({ description, label }) => ({
      name: description.display_name || label,
    })),
    pendingInvites: pendingInvites(state),
  };
}

function takeLabel(labels: (string | undefined)[], label: string | undefined) {
  const index = labels.indexOf(label);
  if (index < 0) {
    return false;
  }
  labels.splice(index, 1);
  return true;
}

export function formerPeopleProgress(snapshot: FormerPeople, trust: ClientTrust) {
  const owners = trust.subjects.flatMap((subject) =>
    subject.registration.role === "owner"
      ? subject.devices.map((device) => device.label || undefined)
      : [],
  );
  const named = snapshot.ownerDevices.map(({ label }) => takeLabel(owners, label));
  const members = new Map(
    trust.subjects
      .filter((s) => s.member && s.registration.role === "member")
      .map((s) => [s.registration.accountId, s.devices.length]),
  );
  const nodes = (trust.nodes ?? []).map(({ description }) => description.display_name);
  return {
    ownerDevices: snapshot.ownerDevices.map(({ label }, index) => ({
      label,
      state:
        named[index] || takeLabel(owners, undefined)
          ? ("reconnected" as const)
          : ("waiting" as const),
    })),
    members: snapshot.members.map(({ accountId, label, role }) => {
      const count = members.get(accountId);
      const state: "not_invited" | "joined" | "invited" =
        count === undefined ? "not_invited" : count > 0 ? "joined" : "invited";
      return { accountId, label, role, state };
    }),
    nodes: snapshot.nodes.map(({ name }) => ({
      name,
      state: takeLabel(nodes, name) ? ("paired" as const) : ("waiting" as const),
    })),
    pendingInvites: snapshot.pendingInvites,
  };
}

export async function upgradeImpact(record: StoredClaw, scheduler: ResetScheduler | undefined) {
  const state = predecessor(record);
  return {
    ownerDevices: remoteOwners(state).length,
    members: Object.keys(state.members).length,
    nodes: Object.keys(state.nodes).length,
    pendingInvites: pendingInvites(state),
    automations: scheduler?.openClawIdResetImpact?.(lineage(state))?.enabled ?? null,
  };
}

function automationHold(result: { stopRequested: number } | undefined) {
  if (!result) {
    return "Check the automation scheduler so the Gateway can confirm that runs have stopped.";
  }
  const { stopRequested } = result;
  return stopRequested === 0
    ? undefined
    : `Check active runs in Automations. Waiting for ${stopRequested} ${stopRequested === 1 ? "run" : "runs"} to stop.`;
}

export async function stopPredecessorRuns(
  record: StoredClaw,
  scheduler: ResetScheduler | undefined,
  guard: () => void,
) {
  const stage = record.upgrade;
  if (
    !scheduler?.stopOpenClawIdRuns ||
    (stage?.state === "switching" && (await scheduler.prepareStoreKey?.()) !== stage.storeKey)
  ) {
    throw new Error("OpenClaw ID upgrade scheduler changed");
  }
  guard();
  return automationHold(await scheduler.stopOpenClawIdRuns(lineage(predecessor(record))));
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
    ...(record.token_bindings ?? []).map(({ peer_key }) => peer_key),
  ]);
  const nodes = Object.keys(state.nodes);
  for (const node of nodes) {
    peers.delete(node);
  }
  if (!effects?.stopPredecessorWork) {
    throw new Error("OpenClaw ID upgrade work cancellation unavailable");
  }
  guard();
  const disconnect = (keys: string[]) => {
    const connections = effects.captureConnections(keys);
    if (connections.length) {
      effects.closeConnections(connections);
    }
  };
  disconnect([...peers]);
  const runs = await stopPredecessorRuns(record, scheduler, guard);
  guard();
  const result = await effects.stopPredecessorWork(lineage(state));
  guard();
  if (result.status !== "stopped") {
    const workers = result.workerIds?.map((workerId) => {
      const ids = result.runningProcesses
        ?.filter((row) => row.workerId === workerId)
        .map((row) => row.processId);
      return ids?.length ? `${workerId} (${ids.join(", ")})` : workerId;
    });
    return {
      blocked: workers?.length
        ? `Stop running processes and reconnect these workers, or move or retire their placements before trying again: ${workers.join(", ")}.`
        : "Stop remaining background work and reconnect unavailable workers before trying again.",
    };
  }
  if (nodes.length) {
    disconnect(nodes);
  }
  return { runs };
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
  const suspension = await scheduler.suspendOpenClawIdJobs(lineage(state), assertCurrent);
  assertCurrent();
  return automationHold(suspension);
}

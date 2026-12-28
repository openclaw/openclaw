import type {
  Membership,
  MembershipDevice,
  MembershipInvite,
  MembershipMutation,
} from "../../lib/openclaw-id/membership.ts";
import type { AccessHost, AccessRequest } from "./access-host.ts";
import type { AccessParams } from "./access-location.ts";
import type { DeviceReview, PendingDevice } from "./device-request.ts";
import type { CreatedInvite } from "./invites.ts";
import { memberDeviceRemovalKeys } from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import type { SandboxSetup } from "./sandbox-role-notice.tsx";
import type { Link, Member, MemberDevice, NodeInvite, NodeRecord, Role } from "./types.ts";

export type AccessModel = {
  readonly host: AccessHost;
  readonly motion: PeopleMotion;
  readonly sandboxSetup: SandboxSetup;
  readonly nativeDashboard: boolean;
  inventory: () => Membership;
  owner: () => boolean;
  local: () => boolean;
  members: () => Member[];
  self: () => Member | undefined;
  ownDevices: () => MemberDevice[];
  computers: () => NodeRecord[];
  toolsOf: (peerKey: string) => NodeRecord | undefined;
  invites: () => MembershipInvite[];
  createdInvite: () => CreatedInvite | undefined;
  setCreatedInvite: (invite: CreatedInvite | undefined) => void;
  waitingDevice: () => PendingDevice | undefined;
  waitingRow: (row: HTMLElement) => void;
  requestRow: (request: string, row: HTMLElement) => void;
  deviceReview: DeviceReview;
  roles: () => Role[];
  now: () => number;
  disabled: () => boolean;
  busy: () => boolean;
  version: () => string;
  go: (params: AccessParams, options?: { replace?: boolean }) => void;
  run: <T>(
    action: (gateway: AccessRequest, inventory: Membership) => Promise<T>,
    options?: {
      approval?: boolean;
      done?: (result: T, mayFocus: () => boolean) => void;
    },
  ) => Promise<T | undefined>;
  apply: (change: MembershipMutation, options: { notice: string; leaveTo?: AccessParams }) => void;
  getKit: () => void;
  addComputer: () => void;
  reviewComputer: (inviteId: string) => void;
};

export function memberTarget(pending: NonNullable<MembershipInvite["pending"]>) {
  const target = pending.request.target;
  return target.role === "member" ? target : undefined;
}

export function devicesOf(rows: MembershipDevice[], currentPeerKey?: string): MemberDevice[] {
  const devices: MemberDevice[] = rows.map((device) => ({
    ...device,
    current: device.peerKey === currentPeerKey,
    deviceFp: null,
    approvedBy: null,
    lastSeen: null,
    lastSeenAt: device.lastSeenAt ?? null,
    connections: device.connections ?? 0,
    runs: device.runs ?? [],
  }));
  if (currentPeerKey) {
    for (const device of devices) {
      if (memberDeviceRemovalKeys(devices, device).has(currentPeerKey)) {
        device.removable = false;
      }
    }
  }
  return devices;
}

export function membersOf(inventory: Membership): Member[] {
  const self = inventory.role === "member";
  return inventory.members
    .filter((row) => !self || row.accountId === inventory.accountId)
    .map((row) => {
      const devices = devicesOf(row.devices, self ? inventory.currentPeerKey : undefined);
      return {
        accountId: row.accountId,
        role: row.role,
        roleDefined: self
          ? undefined
          : inventory.roles?.some((role) => role.name === row.role && role.defined),
        email: row.email,
        displayName: row.displayName,
        recoveryKit: row.hasKit,
        approvedAt: row.approvedAt,
        devices,
        peerKeys: devices.map((device) => device.peerKey),
      };
    });
}

export function nodesOf(inventory: Membership): Link {
  const nodeInvites: NodeInvite[] = [];
  for (const invite of inventory.invites) {
    if (invite.kind !== "node") {
      continue;
    }
    const pending = invite.pending;
    if (pending && pending.request.target.role !== "node") {
      continue;
    }
    const expiresAt = invite.expiresAtMs / 1000;
    nodeInvites.push({
      inviteId: invite.inviteId,
      label: invite.label,
      status: pending ? "pending" : "open",
      expiresAt,
      parentPeerKey: invite.parentPeerKey,
      pending:
        pending && pending.request.target.role === "node"
          ? {
              description: pending.request.target.description,
              verificationCode: pending.code,
              peerKey: pending.request.peerKey,
              requestedAt: (pending.requestedAtMs ?? 0) / 1000,
              decideBy: expiresAt,
            }
          : undefined,
    });
  }
  return {
    linked: true,
    nodes: inventory.nodes.map((node) => ({
      ...node,
      label: node.description.display_name || node.nodeId,
    })),
    nodeInvites,
  };
}

import { getLocale } from "../../lib/reactive/i18n.ts";
import type {
  Member,
  MemberDevice,
  MemberRemovalImpact,
  OwnerDevice,
  RemovalSummary,
} from "./types.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function formatDay(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString(getLocale(), {
    month: "short",
    day: "numeric",
  });
}

export function memberName(member: Member): string {
  return member.displayName || member.email || member.accountId;
}

export function countDevices(count: number): string {
  return `${count} ${count === 1 ? "device" : "devices"}`;
}

function formatAgo(atMs: number, nowMs: number): string {
  const elapsed = Math.max(0, nowMs - atMs);
  if (elapsed < MINUTE_MS) {
    return "just now";
  }
  if (elapsed < HOUR_MS) {
    return `${Math.floor(elapsed / MINUTE_MS)} min ago`;
  }
  if (elapsed < DAY_MS) {
    return `${Math.floor(elapsed / HOUR_MS)} h ago`;
  }
  const days = Math.floor(elapsed / DAY_MS);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

export function memberPresence(devices: readonly MemberDevice[], nowMs: number): string {
  if (devices.some((device) => device.connections > 0)) {
    return "active now";
  }
  const seen = devices
    .flatMap((device) => [
      device.lastSeenAt,
      device.lastSeen === null ? null : device.lastSeen * 1000,
    ])
    .filter((value): value is number => typeof value === "number");
  return seen.length > 0 ? `last seen ${formatAgo(Math.max(...seen), nowMs)}` : "not seen yet";
}

export function memberRunning(
  devices: readonly MemberDevice[],
  sessionTitle: (sessionKey: string) => string | undefined,
): string | undefined {
  const runs = devices.flatMap((device) => device.runs);
  if (runs.length === 0) {
    return undefined;
  }
  const title = runs.length === 1 ? sessionTitle(runs[0]!.sessionKey) : undefined;
  return title
    ? `running “${title}”`
    : `running ${runs.length} ${runs.length === 1 ? "task" : "tasks"}`;
}

export function deviceApprover(
  device: MemberDevice,
  memberDevices: readonly MemberDevice[],
  ownerDevices: readonly OwnerDevice[],
): string {
  if (device.approval === "kit") {
    return "Added with a recovery kit";
  }
  if (device.approval === "owner") {
    return "Approved by the owner";
  }
  if (device.approvedByPeerKey) {
    const parent = memberDevices.find(
      (candidate) => candidate.peerKey === device.approvedByPeerKey,
    );
    return parent ? `Approved by ${parent.label}` : "Approver unavailable";
  }
  const approver = device.approvedBy;
  if (!approver) {
    return "Approver unavailable";
  }
  if (approver.kind === "invite") {
    return `Approved via invite ${approver.invite_id}`;
  }
  if (approver.kind === "member_recovery_kit") {
    return "Added with a recovery kit";
  }
  if (approver.kind === "owner") {
    return approver.by === "root"
      ? "Approved with the recovery key"
      : `Approved by owner device ${ownerDevices.find((owner) => owner.deviceFp === approver.by)?.label ?? approver.by}`;
  }
  return `Approved by ${memberDevices.find((member) => member.deviceFp === approver.device_fp)?.label ?? approver.device_fp}`;
}

export function memberDeviceRemovalKeys(devices: readonly MemberDevice[], target: MemberDevice) {
  const removed = new Set([target.peerKey]);
  const pending = [target];
  for (const parent of pending) {
    for (const device of devices) {
      if (
        !removed.has(device.peerKey) &&
        (device.approvedByPeerKey === parent.peerKey ||
          (parent.deviceFp &&
            device.approvedBy?.kind === "member_device" &&
            device.approvedBy.device_fp === parent.deviceFp))
      ) {
        removed.add(device.peerKey);
        pending.push(device);
      }
    }
  }
  return removed;
}

export function roleName(role: string): string {
  return role === "operator" ? "Operator" : role === "viewer" ? "Viewer" : role;
}

export function removalAutomationsWarning(removal: MemberRemovalImpact | undefined): string {
  if (removal?.keepsAccess) {
    return "Their automations stay, because they have another sign-in or a linked chat account. If that chat account isn't working, reconnect it to run them. If they no longer have either when you remove them, any automations they own are permanently deleted.";
  }
  const count = removal?.automations;
  return `Any automations they own${count ? ` (${count} right now)` : ""} are permanently deleted. This can't be undone.`;
}

export function unconfirmedStopNote(count: number): string {
  return `${count} deleted ${count === 1 ? "automation" : "automations"} may still have a command running. Ask whoever runs the Gateway computer to check for it and stop it.`;
}

export function removalNote(name: string, removal: RemovalSummary | null): string {
  if (!removal) {
    return `${name} removed`;
  }
  const parts = [`${name} removed`];
  parts.push(
    `${removal.connectionsClosed} ${removal.connectionsClosed === 1 ? "connection" : "connections"} closed`,
  );
  parts.push(`${removal.runsCancelled} ${removal.runsCancelled === 1 ? "task" : "tasks"} stopped`);
  if (removal.automationsUnconfirmed) {
    parts.push(unconfirmedStopNote(removal.automationsUnconfirmed));
  }
  return parts.join(" · ");
}

export function personInitials(name: string): string {
  return name
    .split("@")[0]!
    .split(/[\s._-]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join("")
    .toLocaleUpperCase();
}

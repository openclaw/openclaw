import type { IconName } from "../../components/solid/icon.tsx";
import { getLocale } from "../../lib/reactive/i18n.ts";
import type { AccessHost } from "./access-host.ts";
import { roleText } from "./access-text.ts";
import { roleName } from "./people-format.ts";
import { definedRoles } from "./people-roles.ts";
import type { MemberDevice, Role } from "./types.ts";

const DAY_MS = 86_400_000;

export function deviceIcon(label: string): IconName {
  if (/iphone|android|pixel|galaxy|phone|ipad|tablet/iu.test(label)) {
    return "smartphone";
  }
  return "monitor";
}

function daysBetween(fromMs: number, toMs: number): number {
  const day = (value: number) => {
    const date = new Date(value);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
  };
  return day(toMs) - day(fromMs);
}

export function formatDate(atMs: number, nowMs = Date.now()): string {
  const date = new Date(atMs);
  return date.toLocaleDateString(getLocale(), {
    month: "long",
    day: "numeric",
    ...(date.getFullYear() === new Date(nowMs).getFullYear() ? {} : { year: "numeric" }),
  });
}

function lastUse(device: MemberDevice): number | "now" | null {
  if (device.current || device.connections > 0) {
    return "now";
  }
  const seen = device.lastSeenAt;
  const added = device.enrolledAtMs ?? 0;
  return seen && Math.floor(seen / 1000) > Math.floor(added / 1000) ? seen : null;
}

export function usedText(device: MemberDevice, nowMs: number): string {
  const used = lastUse(device);
  if (used === "now") {
    return roleText("inUse");
  }
  if (used === null) {
    return device.enrolledAtMs
      ? roleText("addedOn", { date: formatDate(device.enrolledAtMs, nowMs) })
      : "";
  }
  const days = daysBetween(used, nowMs);
  return days <= 0
    ? roleText("usedToday")
    : days === 1
      ? roleText("usedYesterday")
      : roleText("usedOn", { date: formatDate(used, nowMs) });
}

export function lastUsedValue(device: MemberDevice, nowMs: number): string | undefined {
  const used = lastUse(device);
  if (used === "now") {
    return roleText("now");
  }
  if (used === null) {
    return undefined;
  }
  const days = daysBetween(used, nowMs);
  return days <= 0
    ? roleText("today")
    : days === 1
      ? roleText("yesterday")
      : formatDate(used, nowMs);
}

export function approvedFrom(
  device: MemberDevice,
  devices: readonly MemberDevice[],
  ownerDevice: boolean,
): string | undefined {
  if (device.approval === "kit") {
    return roleText("fromKit");
  }
  if (device.approval === "owner") {
    return roleText(ownerDevice ? "fromHost" : "fromOwner");
  }
  return devices.find((candidate) => candidate.peerKey === device.approvedByPeerKey)?.label;
}

export function deviceCount(count: number): string {
  return count === 1
    ? roleText("deviceCountOne")
    : roleText("deviceCount", { count: String(count) });
}

export function expiryText(expiresAtMs: number, nowMs: number): string {
  const days = daysBetween(nowMs, expiresAtMs);
  return days <= 0
    ? roleText("expiresToday")
    : days === 1
      ? roleText("expiresTomorrow")
      : roleText("expiresIn", { count: String(days) });
}

export function roleTitle(role: string): string {
  const name = roleName(role);
  return name.charAt(0).toLocaleUpperCase() + name.slice(1);
}

const ACCESS_ORDER = ["none", "invited", "view", "suggest", "write"];
const INVITED_ORDER = ["read", "suggest", "send"];
const PERMISSION_ORDER = ["read-only", "guarded", "workspace", "full"];

export function rolesByAccess(roles: readonly Role[]) {
  const rank = (role: Extract<Role, { defined: true }>) =>
    role.admin ? ACCESS_ORDER.length : ACCESS_ORDER.indexOf(role.sessions);
  const invitedRank = (role: Extract<Role, { defined: true }>) =>
    role.maxInvitedAccess ? INVITED_ORDER.indexOf(role.maxInvitedAccess) : INVITED_ORDER.length;
  const permissionRank = (role: Extract<Role, { defined: true }>) =>
    role.maxInvitedAccess === "send"
      ? PERMISSION_ORDER.indexOf(role.invitedPermission ?? "workspace")
      : 0;
  return roles
    .filter((role) => role.defined)
    .toSorted(
      (a, b) =>
        rank(a) - rank(b) ||
        invitedRank(a) - invitedRank(b) ||
        permissionRank(a) - permissionRank(b) ||
        (a.name < b.name ? -1 : 1),
    );
}

export function roleSummary(role: Role): string {
  if (!definedRoles([role]).length) {
    return roleText("roleBadName");
  }
  if (!role.defined) {
    return "";
  }
  if (role.sandbox?.ready === false) {
    return roleText("roleNeedsSetup");
  }
  if (role.admin) {
    return roleText("roleAdmin");
  }
  switch (role.sessions) {
    case "write":
      return roleText("roleWrite");
    case "suggest":
      return roleText("roleSuggest");
    case "view":
      return roleText("roleView");
    case "invited":
      return roleText(
        role.maxInvitedAccess === "send"
          ? "roleInvitedSend"
          : role.maxInvitedAccess === "suggest"
            ? "roleInvitedSuggest"
            : role.maxInvitedAccess === "read"
              ? "roleInvitedRead"
              : "roleInvited",
      );
    default:
      return roleText("roleNone");
  }
}

export function sessionTitleFrom(host: AccessHost) {
  return (sessionKey: string): string | undefined => {
    const key = host.sessions.normalizeKey(sessionKey);
    const row = host.sessions.rows.find((candidate) => candidate.key === key);
    return row?.derivedTitle || row?.displayName || row?.label || undefined;
  };
}

export function runningText(
  devices: readonly MemberDevice[],
  sessionTitle: (sessionKey: string) => string | undefined,
): string | undefined {
  const runs = devices.flatMap((device) => device.runs);
  if (!runs.length) {
    return undefined;
  }
  return runs.length === 1
    ? sessionTitle(runs[0]!.sessionKey) || roleText("oneTask")
    : roleText("someTasks", { count: String(runs.length) });
}

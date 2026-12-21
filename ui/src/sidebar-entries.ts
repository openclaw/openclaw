import { isValidWorkboardBoardId } from "@openclaw/workboard-contract";
import {
  DEFAULT_RAIL_SHORTCUTS,
  parseSidebarSessionReference,
} from "../../packages/gateway-protocol/src/schema/ui-navigation-preferences.ts";
import type { RouteId } from "./app-route-paths.ts";

export const SIDEBAR_NAV_ROUTES = [
  "dashboards",
  "usage",
  "cron",
  "sessions",
  "systems",
  "meetings",
  "plugins",
  "portals",
] as const satisfies readonly RouteId[];

type PersistedSidebarRoute = (typeof SIDEBAR_NAV_ROUTES)[number];

function isPersistedSidebarRoute(value: unknown): value is PersistedSidebarRoute {
  return SIDEBAR_NAV_ROUTES.includes(value as PersistedSidebarRoute);
}

export type SidebarZoneEntry =
  | { type: "route"; route: PersistedSidebarRoute }
  | { type: "plugin"; key: string }
  | { type: "session"; key: string; rail?: true }
  | { type: "person"; profileId: string }
  | { type: "portal"; key: string };

export const DEFAULT_SIDEBAR_ENTRIES = DEFAULT_RAIL_SHORTCUTS;

export function parseSidebarEntry(value: unknown): SidebarZoneEntry | null {
  if (typeof value !== "string") {
    return null;
  }
  if (value.startsWith("route:")) {
    const route = value.slice("route:".length);
    if (route === "workboard") {
      return { type: "plugin", key: "workboard/workboard" };
    }
    return isPersistedSidebarRoute(route) ? { type: "route", route } : null;
  }
  if (value.startsWith("person:")) {
    const profileId = value.slice("person:".length).trim();
    if (!profileId || /\s/u.test(profileId)) {
      return null;
    }
    for (let index = 0; index < profileId.length; index += 1) {
      if (profileId.charCodeAt(index) < 32) {
        return null;
      }
    }
    return { type: "person", profileId };
  }
  if (value.startsWith("portal:")) {
    const key = value.slice("portal:".length);
    return /^[\w.-]{1,128}$/u.test(key) ? { type: "portal", key } : null;
  }
  if (value.startsWith("workboard:")) {
    const boardId = value.slice("workboard:".length).trim();
    return isValidWorkboardBoardId(boardId)
      ? { type: "plugin", key: `workboard/board-${boardId}` }
      : null;
  }
  if (value.startsWith("plugin:")) {
    const key = value.slice("plugin:".length);
    const separator = key.indexOf("/");
    return separator > 0 && separator < key.length - 1 ? { type: "plugin", key } : null;
  }
  const key = parseSidebarSessionReference(value);
  if (!key) {
    return null;
  }
  return value.startsWith("session-rail:")
    ? { type: "session", key, rail: true }
    : { type: "session", key };
}

export function serializeSidebarEntry(entry: SidebarZoneEntry): string {
  const prefix = entry.type === "session" && entry.rail ? "session-rail" : entry.type;
  const key =
    entry.type === "route" ? entry.route : entry.type === "person" ? entry.profileId : entry.key;
  return `${prefix}:${key}`;
}

export function normalizeSidebarEntries(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return [...sidebarEntriesByKey(value).keys()];
}

export function sidebarEntriesByKey(values: readonly unknown[]): Map<string, SidebarZoneEntry> {
  const entries = new Map<string, SidebarZoneEntry>();
  for (const value of values) {
    const entry = parseSidebarEntry(value);
    if (entry) {
      entries.set(serializeSidebarEntry(entry), entry);
    }
  }
  return entries;
}

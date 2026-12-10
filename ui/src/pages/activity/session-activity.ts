import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { RouteLocation } from "@openclaw/uirouter";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import type {
  AgentIdentityResult,
  AgentsListResult,
  GatewaySessionRow,
  SessionsListResult,
} from "../../api/types.ts";
import {
  ACTIVITY_PERSON_PARAM,
  activityPersonFromPath,
  activityPersonLocation,
  pathForRoute,
} from "../../app-route-paths.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import type { PresenceViewer } from "../../lib/presence-users.ts";
import { reconcileSessionChanged } from "../../lib/sessions/reconcile.ts";
import { canApplySessionListSnapshot } from "../../lib/sessions/session-list-query.ts";
import type { createSessionRowProvenance } from "../../lib/sessions/session-row-provenance.ts";
import type { CurrentWorkChange } from "./current-work.ts";

export const ACTIVITY_TIME_FILTERS = ["24h", "7d", "30d", "all"] as const;
export const PROFILE_TIME_FILTERS = ["7d", "15d", "30d", "90d"] as const;
/** Phone layouts rearrange controls and rows; matches the settings control sizing breakpoint. */
export const ACTIVITY_PHONE_QUERY = "(max-width: 640px)";
export type ActivityTimeFilter =
  | (typeof ACTIVITY_TIME_FILTERS)[number]
  | (typeof PROFILE_TIME_FILTERS)[number];

export const TIME_LABELS: Record<ActivityTimeFilter, string> = {
  "24h": "activityFeed.time24h",
  "7d": "activityFeed.time7d",
  "15d": "activityFeed.time15d",
  "30d": "activityFeed.time30d",
  "90d": "activityFeed.time90d",
  all: "activityFeed.timeAll",
};

/** Days covered by a day-based period; 24h and all are not day-based. */
export function timeFilterDays(time: ActivityTimeFilter): number | null {
  return time === "24h" || time === "all" ? null : Number.parseInt(time, 10);
}

export type SessionActivityFilters = ReturnType<typeof parseSessionActivityFilters>;

function defaultTimeFilter(personId: string | null): ActivityTimeFilter {
  return personId ? "30d" : "7d";
}

export function parseSessionActivityFilters(search: string, pathPersonId?: string | null) {
  const params = new URLSearchParams(search);
  const rawTime = params.get("time");
  const personId =
    pathPersonId ?? normalizeOptionalString(params.get(ACTIVITY_PERSON_PARAM)) ?? null;
  const choices: readonly ActivityTimeFilter[] = personId
    ? PROFILE_TIME_FILTERS
    : ACTIVITY_TIME_FILTERS;
  return {
    personId,
    query: params.get("q")?.trim() ?? "",
    time: choices.find((time) => time === rawTime) ?? defaultTimeFilter(personId),
  };
}

export function sessionActivityLocation(
  filters: SessionActivityFilters,
  basePath = "",
  personLabel?: string,
): { pathname: string; search: string } {
  const params = new URLSearchParams();
  if (filters.time !== defaultTimeFilter(filters.personId)) {
    params.set("time", filters.time);
  }
  if (filters.query) {
    params.set("q", filters.query);
  }
  const serialized = params.toString();
  const search = serialized ? `?${serialized}` : "";
  const pathname = filters.personId
    ? activityPersonLocation(filters.personId, basePath, personLabel).pathname
    : pathForRoute("activity", basePath);
  return { pathname, search };
}

export function canonicalSessionActivityLocation(
  location: RouteLocation,
  personId: string,
  label: string | undefined,
  basePath: string,
): RouteLocation | null {
  const params = new URLSearchParams(location.search);
  const pathReference = activityPersonFromPath(location.pathname, basePath);
  const compactReference = (pathReference ?? params.get(ACTIVITY_PERSON_PARAM))?.replaceAll(
    "-",
    "",
  );
  const prefixLength =
    compactReference &&
    /^[0-9a-f]{8,32}$/.test(compactReference) &&
    personId.replaceAll("-", "").startsWith(compactReference)
      ? compactReference.length
      : 32;
  // Empty filtered pages carry no profile metadata; retain the readable incoming link.
  const pathname =
    pathReference && !label
      ? location.pathname
      : activityPersonLocation(personId, basePath, label, prefixLength).pathname;
  params.delete(ACTIVITY_PERSON_PARAM);
  const query = params.toString();
  const search = query ? `?${query}` : "";
  return pathname === location.pathname && search === location.search
    ? null
    : { pathname, search, hash: location.hash };
}

function compareSessionActivity(a: GatewaySessionRow, b: GatewaySessionRow): number {
  const recency = sessionActivityTimestamp(b) - sessionActivityTimestamp(a);
  return recency || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

type ActivityRowProvenance = ReturnType<typeof createSessionRowProvenance>;

/** List reads own membership; events update the held window until the next read. */
export function reconcileSessionActivityRead(
  incoming: SessionsListResult,
  previous: SessionsListResult | undefined,
  provenance: ActivityRowProvenance,
  revision: number,
): SessionsListResult {
  const held = new Map(
    (previous?.sessions ?? []).flatMap((row) => {
      const identity = provenance.identity(row);
      return identity ? [[identity, row] as const] : [];
    }),
  );
  let orderChanged = false;
  const sessions = incoming.sessions.map((row) => {
    const identity = provenance.identity(row);
    const existing = identity ? held.get(identity) : undefined;
    provenance.observeReadRow(row, revision, row.agentId);
    const merged = existing ? provenance.mergeRow(existing, row, row.agentId) : row;
    orderChanged ||= sessionActivityTimestamp(merged) !== sessionActivityTimestamp(row);
    return merged;
  });
  return {
    ...incoming,
    sessions: orderChanged ? sessions.toSorted(compareSessionActivity) : sessions,
  };
}

/** Unfiltered Activity holds its admitted window; aggregate facets refresh separately. */
export function reconcileSessionActivity(
  result: SessionsListResult,
  changes: Iterable<CurrentWorkChange>,
  provenance: ActivityRowProvenance,
  revision: number,
): { result: SessionsListResult; requiresRefresh: boolean } {
  let nextResult = result;
  let requiresRefresh = false;
  for (const change of changes) {
    if (
      !change.snapshot ||
      !canApplySessionListSnapshot(
        nextResult,
        change.snapshot,
        { archivedFilter: "all", limit: 100, excludeSubagents: true, excludeDock: true },
        "activity",
      )
    ) {
      requiresRefresh = true;
      continue;
    }
    const next = reconcileSessionChanged(
      nextResult,
      change.snapshot,
      { archivedFilter: "all" },
      (row, existing, _fields, info) => {
        provenance.observeReadRow(row, revision, info.agentId);
        return !info.hasActivitySummary &&
          row.activitySummary === undefined &&
          existing.activitySummary
          ? provenance.inheritRow({ ...row, activitySummary: existing.activitySummary }, row)
          : row;
      },
    ).result;
    if (next) {
      nextResult = { ...next, sessions: next.sessions.toSorted(compareSessionActivity) };
    }
  }
  return { result: nextResult, requiresRefresh };
}

export function sessionActivityOwner(
  row: GatewaySessionRow,
  agentsList: AgentsListResult | null | undefined,
  agentIdentity?: AgentIdentityResult | null,
): PresenceViewer {
  const actor = row.owner?.actor ?? row.createdActor;
  const agentId = normalizeOptionalString(row.agentId);
  return {
    id: normalizeOptionalString(actor?.id) ?? agentId ?? "system",
    name: actor ? normalizeOptionalString(actor.label) : agentId,
    avatarUrl: actor
      ? normalizeOptionalString(actor.avatarUrl)
      : (resolveAgentAvatarUrl(
          agentsList?.agents.find((agent) => agent.id === agentId) ?? {},
          agentIdentity,
        ) ?? undefined),
    watchedSessions: [],
  };
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function projectSessionActivity(result: SessionsListResult | undefined) {
  const visible = result?.sessions ?? [];
  const people = (result?.people ?? []).map((person) => ({
    id: person.identity.id,
    name: person.label,
    avatarUrl: person.avatarUrl,
    watchedSessions: [],
    count: person.sessionCount,
  }));
  const grouped = new Map<string, GatewaySessionRow[]>();
  for (const row of visible) {
    const timestamp = sessionActivityTimestamp(row);
    const key = timestamp > 0 ? dayKey(timestamp) : "unknown";
    const existing = grouped.get(key);
    if (existing) {
      existing.push(row);
    } else {
      grouped.set(key, [row]);
    }
  }
  const days = [...grouped.entries()].map(([key, sessions]) => ({
    key,
    timestamp:
      key === "unknown"
        ? null
        : new Date(sessionActivityTimestamp(sessions[0]!)).setHours(0, 0, 0, 0),
    sessions,
  }));
  return {
    days,
    matchedCount: result?.totalCount ?? visible.length,
    people,
    sessions: visible,
    timeCount: result ? (result.peopleSessionCount ?? visible.length) : undefined,
  };
}

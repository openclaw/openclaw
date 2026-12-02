/// <reference lib="es2024.collection" />

import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { GatewaySessionRow } from "../../api/types.ts";
import { resolveSessionDisplayKind } from "../session-display.ts";
import { sessionActorGroupId } from "./catalog-project-grouping.ts";
import { parseAgentSessionKey, parseSessionKeyParts } from "./session-key.ts";

export const SESSION_GROUP_MODES = [
  "none",
  "category",
  "person",
  "channel",
  "kind",
  "agent",
  "date",
] as const;

export type SessionsGroupBy = (typeof SESSION_GROUP_MODES)[number];

/** Group id for rows without a value in the active mode (category-less, key-less, etc.). */
export const UNGROUPED_ID = "";

const DATE_BUCKET_ORDER = ["today", "yesterday", "week", "older", UNGROUPED_ID] as const;

export type SessionRowGroup = {
  id: string;
  rows: GatewaySessionRow[];
};

export function normalizeSessionsGroupBy(raw: unknown): SessionsGroupBy {
  return SESSION_GROUP_MODES.find((mode) => mode === raw) ?? "none";
}

function createDateGroupResolver(now: number): (row: GatewaySessionRow) => string {
  const today = new Date(now);
  // Calendar midnights can be 23 or 25 hours apart across daylight-saving changes.
  const startOfDay = (daysAgo: number) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo).getTime();
  const startOfToday = startOfDay(0);
  const startOfYesterday = startOfDay(1);
  const startOfWeek = startOfDay(6);
  return ({ updatedAt }) => {
    if (updatedAt == null || updatedAt <= 0) {
      return UNGROUPED_ID;
    }
    if (updatedAt >= startOfToday) {
      return "today";
    }
    if (updatedAt >= startOfYesterday) {
      return "yesterday";
    }
    return updatedAt >= startOfWeek ? "week" : "older";
  };
}

function resolveSessionGroupId(row: GatewaySessionRow, mode: SessionsGroupBy): string {
  switch (mode) {
    case "category":
      return row.category?.trim() ?? UNGROUPED_ID;
    case "person":
      return sessionActorGroupId(row.owner?.actor);
    case "channel":
      return row.channel ?? parseSessionKeyParts(row.key)?.channel ?? UNGROUPED_ID;
    case "kind":
      return resolveSessionDisplayKind(row);
    case "agent":
      // parseSessionKeyParts only matches channel-style keys; plain agent
      // sessions like "agent:main:main" need the agent:<id>:<rest> parser.
      return parseAgentSessionKey(row.key)?.agentId ?? UNGROUPED_ID;
    default:
      return UNGROUPED_ID;
  }
}

/**
 * Partition sorted rows into ordered groups; row order within groups is preserved.
 * Category mode also emits empty groups for `knownCategories` so they stay drop targets,
 * and always emits the trailing ungrouped bucket.
 */
export function groupSessionRows(params: {
  rows: readonly GatewaySessionRow[];
  mode: SessionsGroupBy;
  knownCategories?: readonly string[];
}): SessionRowGroup[] {
  const groupId =
    params.mode === "date"
      ? createDateGroupResolver(Date.now())
      : (row: GatewaySessionRow) => resolveSessionGroupId(row, params.mode);
  const byId = Map.groupBy(params.rows, groupId);
  const ids = orderedGroupIds(params.mode, byId, params.knownCategories ?? []);
  return ids.map((id) => ({ id, rows: byId.get(id) ?? [] }));
}

function orderedGroupIds(
  mode: SessionsGroupBy,
  byId: ReadonlyMap<string, GatewaySessionRow[]>,
  knownCategories: readonly string[],
): string[] {
  if (mode === "date") {
    return DATE_BUCKET_ORDER.filter((id) => byId.has(id));
  }
  const known = mode === "category" ? normalizeUniqueTrimmedStringList(knownCategories) : [];
  const ids = [...byId.keys()]
    .filter((id) => id !== UNGROUPED_ID && !known.includes(id))
    .toSorted((a, b) => a.localeCompare(b));
  if (mode === "category" || byId.has(UNGROUPED_ID)) {
    ids.push(UNGROUPED_ID);
  }
  return [...known, ...ids];
}

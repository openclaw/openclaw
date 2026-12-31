import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { compareSessionRowsByUpdatedAt, sessionMatchesArchivedFilter } from "./navigation.ts";
import {
  createUiSessionRowMatcher,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveUiSelectedGlobalAgentId,
  type UiSessionDefaultsHost,
} from "./session-key.ts";
import {
  isPersistedSessionRow,
  isSessionRowOutsideResultScope,
  createExistingSessionMatcher,
  parseSessionChangedEvent,
  preserveRosterPresentationMetadata,
  reconcileParsedSessionChangedRow,
  reconcileSessionRow,
  sessionChangedSnapshots,
  type SessionChangedEventInfo,
  type SessionChangedRowProjection,
  type SessionChangedRowResult,
  type SessionReconcileOptions,
  type SessionRowObservation,
  type ParsedSessionChangedEvent,
} from "./session-row-reconcile.ts";
import { preserveOmittedThinkingMetadata } from "./session-thinking-metadata.ts";
import { replaceWindowRow, sessionCandidates } from "./session-window-index.ts";

export {
  preserveRosterPresentationMetadata,
  readSessionChangedEvent,
  reconcileSessionRow,
} from "./session-row-reconcile.ts";
export type { SessionReconcileOptions, SessionRowObservation } from "./session-row-reconcile.ts";

export type SessionChangedResult = Omit<
  SessionChangedRowResult,
  "reconciled" | "eventTs" | "ownershipChanged" | "disposition"
> & { result: SessionsListResult | null; admittedRows?: GatewaySessionRow[] };

export function projectSessionResultRows(
  result: SessionsListResult | null,
  sessions: GatewaySessionRow[],
): SessionsListResult | null {
  return result && sessions.some((row, index) => row !== result.sessions[index])
    ? { ...result, sessions }
    : result;
}

export function mapSessionResultRows(
  result: SessionsListResult | null,
  project: (row: GatewaySessionRow) => GatewaySessionRow,
): SessionsListResult | null {
  return result && projectSessionResultRows(result, result.sessions.map(project));
}

export function appendSessionResults(
  previous: SessionsListResult,
  page: SessionsListResult,
): SessionsListResult {
  const seen = new Set<string>();
  const sessions = [...previous.sessions, ...page.sessions].filter((row) => {
    if (!row.key || seen.has(row.key)) {
      return false;
    }
    seen.add(row.key);
    return true;
  });
  const totalCount = page.totalCount ?? previous.totalCount;
  const hasMore = page.hasMore ?? (totalCount !== undefined && sessions.length < totalCount);
  return {
    ...page,
    count: sessions.length,
    totalCount,
    hasMore,
    nextOffset: page.nextOffset ?? (hasMore ? sessions.length : null),
    sessions,
  };
}

export function reconcileRosterPresentationMetadata(
  incoming: SessionsListResult | null,
  existing: SessionsListResult | null,
): SessionsListResult | null {
  if (!incoming || !existing) {
    return incoming;
  }
  const existingByKey = new Map<string, GatewaySessionRow>();
  for (const session of existing.sessions) {
    if (
      session.derivedTitle !== undefined ||
      session.lastMessagePreview !== undefined ||
      session.lastAssistantMessage !== undefined
    ) {
      existingByKey.set(session.key, session);
    } else if (existingByKey.size > 0) {
      existingByKey.delete(session.key);
    }
  }
  if (existingByKey.size === 0) {
    return incoming;
  }
  return mapSessionResultRows(incoming, (session) =>
    preserveRosterPresentationMetadata(session, existingByKey.get(session.key)),
  );
}

export function preserveCurrentSessionRow(
  result: SessionsListResult,
  state: { result: Pick<SessionsListResult, "sessions"> | null; agentId: string | null },
  snapshot: UiSessionDefaultsHost & { sessionKey?: string },
  backgroundHydrate: boolean,
): SessionsListResult {
  const currentKey = snapshot.sessionKey?.trim();
  const previous = state.result?.sessions;
  if (!currentKey || !previous?.length) {
    return result;
  }
  const parsedAgentId = parseAgentSessionKey(currentKey)?.agentId;
  const currentAgentId = normalizeAgentId(
    parsedAgentId ?? resolveUiSelectedGlobalAgentId(snapshot),
  );
  if (!parsedAgentId && normalizeAgentId(state.agentId ?? "") !== currentAgentId) {
    return result;
  }
  const matches = createUiSessionRowMatcher(snapshot, currentKey);
  const matchesCurrent = (row: GatewaySessionRow) => matches(row.key, row.agentId);
  const previousCurrentRow = previous.find(matchesCurrent);
  if (
    previousCurrentRow &&
    (backgroundHydrate || previousCurrentRow.archived === true) &&
    !result.sessions.some(matchesCurrent)
  ) {
    const sessions = [...result.sessions, previousCurrentRow];
    return { ...result, count: sessions.length, sessions };
  }
  return result;
}

function reconcileSessionChangedSnapshot(
  result: SessionsListResult | null,
  parsed: ParsedSessionChangedEvent | null,
  options: SessionReconcileOptions = {},
  project?: SessionChangedRowProjection,
  existing?: GatewaySessionRow,
): SessionChangedResult {
  if (!parsed) {
    return { applied: false, result };
  }
  const { row, admittedRow, reconciled, eventTs, ownershipChanged, disposition, ...eventResult } =
    reconcileParsedSessionChangedRow(existing, parsed, options, project);
  if (disposition === "outside-scope") {
    return { ...eventResult, row: existing, result };
  }
  if (eventResult.deletedKey) {
    if (!result || !existing) {
      return { ...eventResult, result };
    }
    const sessions = replaceWindowRow(result.sessions, existing, undefined, true);
    return { ...eventResult, result: { ...result, count: sessions.length, sessions } };
  }
  if (!reconciled) {
    return !result && eventResult.applied ? { applied: false, result } : { ...eventResult, result };
  }
  if (!result || !existing) {
    return { applied: false, result };
  }
  let next = result;
  if (row !== existing) {
    const sessions = replaceWindowRow(result.sessions, existing, row);
    next = { ...result, count: sessions.length, sessions };
  }
  const timestamped = eventTs !== undefined && eventTs > next.ts ? { ...next, ts: eventTs } : next;
  const published = ownershipChanged ? { ...timestamped, owners: undefined } : timestamped;
  return { ...eventResult, row, admittedRow, result: published };
}

export function reconcileSessionChanged(
  result: SessionsListResult | null,
  payload: unknown,
  options: SessionReconcileOptions = {},
  project?: SessionChangedRowProjection,
): SessionChangedResult {
  return reconcileParsedSessionChanged(
    result,
    sessionChangedSnapshots(payload).map(parseSessionChangedEvent),
    options,
    project,
  );
}

export function reconcileParsedSessionChanged(
  result: SessionsListResult | null,
  snapshots: readonly (ParsedSessionChangedEvent | null)[],
  options: SessionReconcileOptions,
  project?: SessionChangedRowProjection,
  accepts: (info: SessionChangedEventInfo) => boolean = () => true,
): SessionChangedResult {
  let nextResult = result;
  let primary: SessionChangedResult | undefined;
  const admittedRows: GatewaySessionRow[] = [];
  for (const [index, parsed] of snapshots.entries()) {
    const info = parsed?.[0];
    if (info && !accepts(info)) {
      continue;
    }
    let existing: GatewaySessionRow | undefined;
    if (info && nextResult) {
      const candidates = sessionCandidates(nextResult.sessions, info.key);
      if (candidates.length) {
        const agentId = info.agentId ?? options.selectedGlobalAgentId ?? null;
        const matches = createExistingSessionMatcher(info.key, agentId);
        if (index !== 0) {
          const ancestor =
            agentId === info.agentId
              ? matches
              : createExistingSessionMatcher(info.key, info.agentId);
          if (candidates.some((row) => row.sessionId !== info.sessionId && ancestor(row))) {
            continue;
          }
        }
        existing = candidates.find(matches);
      }
    }
    const changed = reconcileSessionChangedSnapshot(nextResult, parsed, options, project, existing);
    primary ??= changed;
    nextResult = changed.result;
    if (changed.admittedRow) {
      admittedRows.push(changed.admittedRow);
    }
  }
  return {
    ...(primary ?? { applied: false }),
    ...(admittedRows.length ? { applied: true, admittedRows } : {}),
    result: nextResult,
  };
}

export function reconcileSessionHistory(
  result: SessionsListResult | null,
  row: GatewaySessionRow | undefined,
  defaults: SessionsListResult["defaults"] | undefined,
  options: SessionReconcileOptions = {},
  preserveMatchingExistingRow = false,
  observation?: SessionRowObservation,
): SessionsListResult | null {
  if (!row?.key || isSessionRowOutsideResultScope(row, options)) {
    return result;
  }
  if (!result) {
    if (!isPersistedSessionRow(row) && !defaults) {
      return null;
    }
    const reduced =
      isPersistedSessionRow(row) &&
      sessionMatchesArchivedFilter(row, options.archivedFilter ?? "active")
        ? reconcileSessionRow(row, undefined, { ...options, archivedFilter: "all" }, observation)
        : undefined;
    const sessions = reduced?.row ? [reduced.row] : [];
    return {
      ts: Date.now(),
      path: "",
      count: sessions.length,
      defaults: defaults ?? { modelProvider: null, model: null, contextTokens: null },
      sessions,
    };
  }
  const matching = result.sessions.find(
    createExistingSessionMatcher(row.key, row.agentId ?? options.selectedGlobalAgentId ?? null),
  );
  const nextDefaults = defaults
    ? preserveOmittedThinkingMetadata(defaults, result.defaults)
    : result.defaults;
  const resultWithDefaults =
    nextDefaults === result.defaults ? result : { ...result, defaults: nextDefaults };
  const reduced = reconcileSessionRow(
    row,
    matching,
    { ...options, preserveExisting: preserveMatchingExistingRow },
    observation,
  );
  if (
    reduced.disposition === "older" ||
    reduced.disposition === "outside-scope" ||
    reduced.disposition === "invalid"
  ) {
    return result;
  }
  if (reduced.disposition !== "accepted") {
    return resultWithDefaults;
  }
  const sessions = matching
    ? replaceWindowRow(result.sessions, matching, reduced.row)
    : result.sessions.filter((candidate) => candidate.key !== row.key);
  if (!matching && reduced.row) {
    sessions.push(reduced.row);
    sessions.sort(compareSessionRowsByUpdatedAt);
  }
  return { ...resultWithDefaults, count: sessions.length, sessions };
}

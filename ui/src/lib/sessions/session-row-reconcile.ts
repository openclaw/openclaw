import { normalizeSessionProjectionRunId } from "@openclaw/gateway-client/browser";
import {
  asNullableRecord as recordOrNull,
  isStringArray,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as stringValue } from "@openclaw/normalization-core/string-coerce";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionRunStatus } from "../../api/types.ts";
import { isSessionRunStateActive } from "../session-run-state.ts";
import { sessionMatchesArchivedFilter, type SessionArchivedFilter } from "./navigation.ts";
import {
  isUiGlobalSessionKey,
  normalizeAgentId,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
} from "./session-key.ts";
import { isShallowEqualSessionRow } from "./session-row-equality.ts";
import {
  preserveOmittedThinkingMetadata,
  stripThinkingMetadata,
  thinkingMetadataFields,
  thinkingMetadataIdentityMatches,
  type ThinkingMetadataCarrier,
} from "./session-thinking-metadata.ts";

export type SessionReconcileOptions = {
  resultAgentId?: string | null;
  selectedGlobalAgentId?: string | null;
  archivedFilter?: SessionArchivedFilter;
};

export type SessionChangedRowProjection = (
  row: GatewaySessionRow,
  previous: GatewaySessionRow,
  fields: readonly string[],
  info: SessionChangedEventInfo,
) => GatewaySessionRow;

export type SessionChangedRowResult = {
  applied: boolean;
  key?: string;
  row?: GatewaySessionRow;
  admittedRow?: GatewaySessionRow;
  deletedKey?: string;
  reconciled?: true;
  eventTs?: number;
  ownershipChanged?: boolean;
  disposition?: SessionRowReconcileResult["disposition"];
};

export type SessionChangedEventInfo = {
  key: string;
  reason: string | null;
  sessionId?: string;
  updatedAt: number | null;
  snapshotAt?: number;
  hasPermissionMode: boolean;
  hasActivitySummary: boolean;
  thinkingLevel?: string | null;
  agentId: string | null;
  runId: string | null;
  clientRunId: string | null;
  hasActiveRun: boolean | null;
  activeRunIds?: string[] | null;
  status: SessionRunStatus | null;
  archived: boolean | null;
  isAncestorReference: boolean;
};

export function hasUnconfirmedChildLinks(
  previous: GatewaySessionRow,
  children: readonly string[] | undefined,
  filter: SessionArchivedFilter = "active",
  change?: SessionChangedEventInfo | null,
) {
  if (filter === "all" || !children?.length || children === previous.childSessions) {
    return false;
  }
  const known = new Set(previous.childSessions);
  return children.some(
    (key) =>
      !known.has(key) &&
      !(
        change?.key === key &&
        change.archived !== null &&
        change.archived === (filter === "archived")
      ),
  );
}

export function sanitizeSessionRow(row: GatewaySessionRow): GatewaySessionRow {
  const values: unknown[] = Object.values(row);
  if (!values.includes(undefined)) {
    return row;
  }
  const next = { ...row };
  Object.keys(row).forEach((key, index) => {
    if (values[index] === undefined) {
      Reflect.deleteProperty(next, key);
    }
  });
  return next;
}

export function isPersistedSessionRow(row: GatewaySessionRow): boolean {
  return Boolean(row.sessionId?.trim() || row.updatedAt != null);
}

export function preserveRosterPresentationMetadata(
  incoming: GatewaySessionRow,
  existing: GatewaySessionRow | undefined,
): GatewaySessionRow {
  if (
    !existing ||
    !incoming.sessionId ||
    incoming.sessionId !== existing.sessionId ||
    (incoming.derivedTitle !== undefined &&
      incoming.lastMessagePreview !== undefined &&
      incoming.lastAssistantMessage !== undefined)
  ) {
    return incoming;
  }
  let row = incoming;
  for (const field of ["derivedTitle", "lastMessagePreview", "lastAssistantMessage"] as const) {
    const value = incoming[field] === undefined ? existing[field] : undefined;
    if (value === undefined) {
      continue;
    }
    if (row === incoming) {
      const incomingAgentId = sessionAgentId(incoming, null);
      const existingAgentId = sessionAgentId(existing, null);
      if (incomingAgentId && existingAgentId && incomingAgentId !== existingAgentId) {
        return incoming;
      }
      row = { ...incoming };
    }
    const values: Record<string, unknown> = row;
    values[field] = value;
  }
  return row;
}

function isStaleForActiveSession(
  incoming: GatewaySessionRow,
  existing: GatewaySessionRow | undefined,
): boolean {
  if (!existing || !isSessionRunStateActive(existing) || isSessionRunStateActive(incoming)) {
    return false;
  }
  if (
    incoming.snapshotAt !== undefined &&
    existing.snapshotAt !== undefined &&
    incoming.snapshotAt > existing.snapshotAt
  ) {
    return false;
  }
  const incomingUpdatedAt = incoming.updatedAt ?? 0;
  return (
    (existing.updatedAt ?? 0) >= incomingUpdatedAt ||
    (typeof existing.startedAt === "number" && existing.startedAt >= incomingUpdatedAt)
  );
}

const rowComparisonKeys = new WeakMap<GatewaySessionRow, { key: string; comparison: string }>();

function rowComparisonKey(row: GatewaySessionRow): string {
  const previous = rowComparisonKeys.get(row);
  if (previous && previous.key === row.key) {
    return previous.comparison;
  }
  const comparison = normalizeDefaultMainSessionAliasForUi(row.key);
  rowComparisonKeys.set(row, { key: row.key, comparison });
  return comparison;
}

export function createExistingSessionMatcher(
  incomingKey: string,
  selectedGlobalAgentId: string | null,
): (existing: GatewaySessionRow) => boolean {
  const comparisonKey = normalizeDefaultMainSessionAliasForUi(incomingKey);
  const global = isUiGlobalSessionKey(incomingKey);
  const incomingAgentId = parseAgentSessionKey(incomingKey)?.agentId ?? selectedGlobalAgentId;
  const incomingAgent = incomingAgentId?.trim() ? normalizeAgentId(incomingAgentId) : null;
  return (existing) => {
    const equivalent = Boolean(comparisonKey) && rowComparisonKey(existing) === comparisonKey;
    if (!equivalent && (!global || existing.kind !== "global")) {
      return false;
    }
    const existingAgentId = sessionAgentId(existing, null);
    if (existingAgentId && incomingAgent && existingAgentId !== incomingAgent) {
      return false;
    }
    if (equivalent) {
      return true;
    }
    const parsed = parseAgentSessionKey(existing.key);
    return (
      parsed?.agentId !== undefined &&
      normalizeAgentId(parsed.agentId) === normalizeAgentId(selectedGlobalAgentId ?? "")
    );
  };
}

export function matchesExistingSession(
  existing: GatewaySessionRow,
  incomingKey: string,
  selectedGlobalAgentId: string | null,
): boolean {
  return createExistingSessionMatcher(incomingKey, selectedGlobalAgentId)(existing);
}

function sessionAgentId(
  row: GatewaySessionRow,
  selectedGlobalAgentId: string | null,
): string | null {
  const parsed = parseAgentSessionKey(row.key);
  if (parsed?.agentId) {
    return normalizeAgentId(parsed.agentId);
  }
  if (row.agentId?.trim()) {
    return normalizeAgentId(row.agentId);
  }
  if (row.kind === "global" && selectedGlobalAgentId?.trim()) {
    return normalizeAgentId(selectedGlobalAgentId);
  }
  return null;
}

function recordValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function recordString(record: Record<string, unknown>, key: string): string | undefined {
  return stringValue(recordValue(record, key));
}

function sessionRunStatus(value: unknown): SessionRunStatus | null {
  return value === "running" ||
    value === "queued" ||
    value === "done" ||
    value === "failed" ||
    value === "interrupted" ||
    value === "killed" ||
    value === "timeout"
    ? value
    : null;
}

export type ParsedSessionChangedEvent = readonly [
  info: SessionChangedEventInfo,
  event: Record<string, unknown>,
  source: Record<string, unknown>,
];

const ancestorRevisions = new WeakMap<GatewaySessionRow, string>();

function rememberAncestor(row: GatewaySessionRow, offered: GatewaySessionRow, revision: string) {
  if (isShallowEqualSessionRow(row, offered)) {
    ancestorRevisions.set(row, revision);
  }
}

export function parseSessionChangedEvent(payload: unknown): ParsedSessionChangedEvent | null {
  const event = recordOrNull(payload);
  if (!event) {
    return null;
  }
  const session = recordOrNull(event.session);
  const source = session
    ? {
        ...(Array.isArray(event.ancestorSessions)
          ? Object.fromEntries(Object.entries(event).filter(([, value]) => value === null))
          : event),
        ...session,
      }
    : event;
  const key = recordString(source, "key") ?? recordString(event, "sessionKey");
  if (!key) {
    return null;
  }
  const reason = recordString(event, "reason") ?? recordString(source, "reason") ?? null;
  const sourceHasActiveRun = recordValue(source, "hasActiveRun");
  const hasActiveRun =
    typeof sourceHasActiveRun === "boolean"
      ? sourceHasActiveRun
      : recordValue(event, "hasActiveRun");
  const archived = recordValue(source, "archived");
  const updatedAt = recordValue(source, "updatedAt");
  const snapshotAt = recordValue(source, "snapshotAt");
  const thinkingLevel = recordValue(source, "thinkingLevel");
  const activeRunIds = Object.hasOwn(source, "activeRunIds")
    ? recordValue(source, "activeRunIds")
    : recordValue(event, "activeRunIds");
  return [
    {
      key,
      reason,
      sessionId: recordString(source, "sessionId"),
      updatedAt: typeof updatedAt === "number" ? updatedAt : null,
      snapshotAt:
        typeof snapshotAt === "number" && Number.isFinite(snapshotAt) ? snapshotAt : undefined,
      hasPermissionMode: Object.hasOwn(source, "permissionMode"),
      hasActivitySummary: Object.hasOwn(source, "activitySummary"),
      thinkingLevel:
        typeof thinkingLevel === "string"
          ? thinkingLevel
          : thinkingLevel === null
            ? null
            : undefined,
      agentId: recordString(event, "agentId") ?? null,
      runId: recordString(event, "runId") ?? recordString(source, "runId") ?? null,
      clientRunId:
        recordString(event, "clientRunId") ?? recordString(source, "clientRunId") ?? null,
      hasActiveRun: typeof hasActiveRun === "boolean" ? hasActiveRun : null,
      activeRunIds: activeRunIds === null || isStringArray(activeRunIds) ? activeRunIds : undefined,
      status:
        sessionRunStatus(recordValue(source, "status")) ??
        sessionRunStatus(recordValue(event, "status")),
      archived: typeof archived === "boolean" ? archived : null,
      isAncestorReference: event.ancestorSessionRef === true,
    },
    event,
    source,
  ];
}

export function sessionChangedSnapshots(
  payload: unknown,
  mode: "all" | "skip-refs" = "all",
): unknown[] {
  const snapshots = [payload];
  const event = recordOrNull(payload);
  if (!event || !Array.isArray(event.ancestorSessions)) {
    return snapshots;
  }

  const append = (rows: unknown[], reference: boolean) => {
    for (const value of rows) {
      const row = recordOrNull(value);
      const key = stringValue(row?.key);
      if (row && key) {
        snapshots.push({
          session: row,
          agentId: stringValue(row.agentId) ?? parseAgentSessionKey(key)?.agentId,
          ts: event.ts,
          ancestorSessions: [],
          ...(reference ? { ancestorSessionRef: true } : {}),
        });
      }
    }
  };
  append(event.ancestorSessions, false);
  if (mode === "all" && Array.isArray(event.ancestorSessionRefs)) {
    append(event.ancestorSessionRefs, true);
  }
  return snapshots;
}

export function hasSessionChangedAncestorCoverage(
  rows: readonly GatewaySessionRow[],
  key: string,
  parentKeys: readonly (string | null | undefined)[],
  coversParent?: (parent: GatewaySessionRow) => boolean,
): boolean {
  const comparisonKey = normalizeDefaultMainSessionAliasForUi(key);
  const matchesChild = (childKey: string) =>
    normalizeDefaultMainSessionAliasForUi(childKey) === comparisonKey;
  const parents = new Set(parentKeys.map(normalizeDefaultMainSessionAliasForUi).filter(Boolean));
  return !rows.some(
    (parent) =>
      ((parents.size > 0 && parents.has(rowComparisonKey(parent))) ||
        (comparisonKey &&
          (parent.childSessions?.some(matchesChild) ||
            parent.sidebarMoves?.added.some(matchesChild)))) &&
      !coversParent?.(parent),
  );
}

export function isTranscriptOnlyUpdate(
  event: GatewayEventFrame,
  scope: SessionChangedEventInfo | null,
): boolean {
  const payload = recordOrNull(event.payload);
  if (!payload || scope?.runId || scope?.clientRunId) {
    return false;
  }
  const transcriptUpdate =
    event.event === "session.message" ||
    (event.event === "sessions.changed" && payload.phase === "message");
  if (!transcriptUpdate) {
    return false;
  }
  if (payload.message === undefined) {
    return payload.messageRole !== "user" && payload.messageHasRun !== true;
  }
  const message = recordOrNull(payload.message);
  const metadata = recordOrNull(message?.["__openclaw"]);
  return (
    stringValue(message?.role)?.toLowerCase() !== "user" &&
    !normalizeSessionProjectionRunId(metadata?.runId)
  );
}

export function readSessionChangedEvent(payload: unknown): SessionChangedEventInfo | null {
  return parseSessionChangedEvent(payload)?.[0] ?? null;
}

const NULLABLE_SESSION_ROW_FIELDS = new Set<string>([
  "updatedAt",
  "activeLeafEntryId",
  "modelOverrideSource",
  "workspaceReadDisabledReason",
]);

export type SessionRowObservation = {
  observe?: (row: GatewaySessionRow) => void;
  isProvisional?: (row: GatewaySessionRow) => boolean;
  project?: (row: GatewaySessionRow, donor?: GatewaySessionRow) => GatewaySessionRow;
};

type SessionRowReconcileOptions = SessionReconcileOptions & {
  preserveExisting?: boolean;
  clearedFields?: readonly string[];
};

type RejectedRowDisposition =
  | "invalid"
  | "outside-scope"
  | "preserved"
  | "older"
  | "unpersisted"
  | "stale-active";

type SessionRowReconcileResult =
  | {
      disposition: RejectedRowDisposition;
      row: GatewaySessionRow | undefined;
      admittedRow?: undefined;
    }
  | {
      disposition: "unchanged" | "accepted";
      row: GatewaySessionRow | undefined;
      admittedRow: GatewaySessionRow;
    };

export function isSessionRowOutsideResultScope(
  row: GatewaySessionRow,
  options: SessionReconcileOptions,
): boolean {
  const resultAgentId = options.resultAgentId?.trim()
    ? normalizeAgentId(options.resultAgentId)
    : null;
  const incomingAgentId = sessionAgentId(row, options.selectedGlobalAgentId ?? null);
  return resultAgentId !== null && incomingAgentId !== null && incomingAgentId !== resultAgentId;
}

export function reconcileSessionRow(
  incoming: GatewaySessionRow | undefined,
  previous: GatewaySessionRow | undefined,
  options: SessionRowReconcileOptions = {},
  observation?: SessionRowObservation,
): SessionRowReconcileResult {
  const reject = (disposition: RejectedRowDisposition): SessionRowReconcileResult => ({
    disposition,
    row: previous,
  });
  if (!incoming?.key) {
    return reject("invalid");
  }
  const session = sanitizeSessionRow(incoming);
  if (isSessionRowOutsideResultScope(session, options)) {
    return reject("outside-scope");
  }
  const existing = previous && observation?.isProvisional?.(previous) ? undefined : previous;
  if (options.preserveExisting && previous) {
    return reject("preserved");
  }
  if (
    session.updatedAt != null &&
    previous?.updatedAt != null &&
    session.updatedAt < previous.updatedAt
  ) {
    return reject("older");
  }
  if (!existing && !isPersistedSessionRow(session)) {
    return reject("unpersisted");
  }
  const visibleKey = previous?.key ?? session.key;
  let admittedRow = preserveRosterPresentationMetadata(
    preserveOmittedThinkingMetadata(
      visibleKey === session.key ? session : { ...session, key: visibleKey },
      existing,
    ),
    existing,
  );
  for (const field of options.clearedFields ?? []) {
    Reflect.deleteProperty(admittedRow, field);
  }
  if (isStaleForActiveSession(admittedRow, previous)) {
    return reject("stale-active");
  }
  admittedRow = observation?.project?.(admittedRow, existing) ?? admittedRow;
  const retained = sessionMatchesArchivedFilter(admittedRow, options.archivedFilter ?? "active");
  if (existing && isShallowEqualSessionRow(admittedRow, existing) && retained) {
    // A projected copy can match using borrowed fields that the read did not confirm.
    const confirmRead = admittedRow === session || isShallowEqualSessionRow(session, existing);
    if (confirmRead) {
      observation?.observe?.(existing);
    }
    return {
      disposition: "unchanged",
      row: existing,
      admittedRow: confirmRead ? existing : admittedRow,
    };
  }
  const row = retained ? admittedRow : undefined;
  if (row) {
    observation?.observe?.(row);
  }
  return { disposition: "accepted", row, admittedRow };
}

export function reconcileParsedSessionChangedRow(
  existing: GatewaySessionRow | undefined,
  parsed: ParsedSessionChangedEvent,
  options: SessionReconcileOptions & { admitSnapshot?: boolean } = {},
  project?: SessionChangedRowProjection,
): SessionChangedRowResult {
  const [info, event, source] = parsed;
  const { key, reason } = info;
  if (info.isAncestorReference) {
    const { key: ancestorReferenceKey } = info;
    if (
      !existing ||
      !info.sessionId ||
      existing.sessionId !== info.sessionId ||
      typeof source.revision !== "string" ||
      ancestorRevisions.get(existing) !== source.revision ||
      info.snapshotAt === undefined ||
      !matchesExistingSession(existing, ancestorReferenceKey, info.agentId) ||
      isSessionRowOutsideResultScope(existing, options)
    ) {
      return { applied: false, key: ancestorReferenceKey, row: existing };
    }
    const retained = {
      ...existing,
      snapshotAt: Math.max(existing.snapshotAt ?? 0, info.snapshotAt),
    };
    const row = project?.(retained, existing, Object.keys(existing), info) ?? retained;
    rememberAncestor(row, retained, source.revision);
    return { applied: true, key: ancestorReferenceKey, row, admittedRow: row, reconciled: true };
  }
  const {
    agentId: _agentId,
    ancestorRevision: _ancestorRevision,
    ancestorSessions: _ancestorSessions,
    ancestorSessionRefs: _ancestorSessionRefs,
    catalogChanged: _catalogChanged,
    clientRunId: _clientRunId,
    compacted: _compacted,
    key: _key,
    phase: _phase,
    reason: _reason,
    runId: _runId,
    session: _session,
    sessionKey: _sessionKey,
    ts: _ts,
    ...rowFields
  } = source;
  if (
    !info.agentId &&
    (isUiGlobalSessionKey(key) || (!parseAgentSessionKey(key) && !Object.keys(rowFields).length))
  ) {
    return { applied: false, key, row: existing };
  }
  if (reason === "delete") {
    if (!info.sessionId || (existing && existing.sessionId !== info.sessionId)) {
      return { applied: false, key, row: existing };
    }
    return { applied: true, key, deletedKey: existing?.key ?? key };
  }
  const kind =
    rowFields.kind === "direct" ||
    rowFields.kind === "group" ||
    rowFields.kind === "global" ||
    rowFields.kind === "unknown"
      ? rowFields.kind
      : existing?.kind;
  const updatedAt =
    typeof rowFields.updatedAt === "number" ? rowFields.updatedAt : existing?.updatedAt;
  const sessionId = stringValue(rowFields.sessionId) ?? existing?.sessionId;
  if (!kind || (!existing && sessionId === undefined && typeof updatedAt !== "number")) {
    return { applied: false, row: existing };
  }
  const eventResult = {
    applied: true as const,
    key,
  };
  const fullSnapshot = Array.isArray(event.ancestorSessions);
  if (!existing && (!options.admitSnapshot || !fullSnapshot || !recordOrNull(event.session))) {
    return eventResult;
  }
  const incomingRuntime = recordOrNull(rowFields.agentRuntime);
  const incomingThinkingIdentity: ThinkingMetadataCarrier = {
    modelProvider: stringValue(rowFields.modelProvider),
    model: stringValue(rowFields.model),
    ...(incomingRuntime ? { agentRuntime: { id: stringValue(incomingRuntime.id) ?? "" } } : {}),
  };
  const existingFields =
    existing && !thinkingMetadataIdentityMatches(incomingThinkingIdentity, existing)
      ? stripThinkingMetadata(existing)
      : existing;
  const snapshotAgentId = stringValue(recordOrNull(event.session)?.agentId);
  const offered = {
    ...(fullSnapshot ? {} : existingFields),
    ...rowFields,
    ...(existing &&
    existing.sessionId === sessionId &&
    (existing.sidebarMoves || rowFields.sidebarMoves)
      ? { sidebarMoves: existing.sidebarMoves }
      : {}),
    key: existing?.key ?? key,
    kind,
    updatedAt: updatedAt ?? null,
    ...(sessionId ? { sessionId } : {}),
    ...(fullSnapshot && snapshotAgentId ? { agentId: snapshotAgentId } : {}),
  };
  const clearedFields: string[] = [];
  const fields: string[] = [];
  for (const field of Object.keys(rowFields)) {
    const value = rowFields[field];
    if (value === undefined) {
      continue;
    }
    fields.push(field);
    if (value === null && !NULLABLE_SESSION_ROW_FIELDS.has(field)) {
      Reflect.deleteProperty(offered, field);
      clearedFields.push(field);
    }
  }
  if (existingFields !== existing) {
    fields.push(...thinkingMetadataFields);
  }
  const reduced = reconcileSessionRow(
    offered,
    existing,
    {
      ...options,
      selectedGlobalAgentId: info.agentId ?? options.selectedGlobalAgentId ?? null,
      clearedFields,
    },
    project && existing
      ? {
          project: (row) => {
            if (fullSnapshot) {
              fields.push("childSessions");
              for (const field of Object.keys(existing)) {
                if (!Object.hasOwn(row, field)) {
                  fields.push(field);
                }
              }
            }
            return project(row, existing, fields, info);
          },
        }
      : undefined,
  );
  const previousOwner = existing?.owner?.actor;
  if (typeof source.ancestorRevision === "string" && reduced.admittedRow) {
    rememberAncestor(reduced.admittedRow, sanitizeSessionRow(offered), source.ancestorRevision);
  }
  const nextOwner = reduced.admittedRow?.owner?.actor;
  const ownershipChanged =
    Boolean(reduced.admittedRow) &&
    (fullSnapshot ||
      Object.hasOwn(rowFields, "owner") ||
      Object.hasOwn(rowFields, "createdActor")) &&
    (previousOwner?.type !== nextOwner?.type ||
      previousOwner?.id !== nextOwner?.id ||
      previousOwner?.label !== nextOwner?.label ||
      existing?.owner?.assignedAt !== reduced.admittedRow?.owner?.assignedAt);
  return {
    ...eventResult,
    row: reduced.row,
    admittedRow: reduced.admittedRow,
    reconciled: true,
    disposition: reduced.disposition,
    ...(typeof event.ts === "number" && Number.isFinite(event.ts) ? { eventTs: event.ts } : {}),
    ownershipChanged,
  };
}

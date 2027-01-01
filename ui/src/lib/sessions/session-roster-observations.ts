import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { createSessionEventRefreshCoordinator } from "./event-refresh-coordinator.ts";
import { deliverToSessionListener } from "./listener-delivery.ts";
import { projectSessionResultRows, reconcileRosterPresentationMetadata } from "./reconcile.ts";
import { createSessionDescribeReads } from "./session-describe.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeDefaultMainSessionAliasForUi,
  normalizeAgentId,
  normalizeSessionKeyForUiComparison,
  parseAgentSessionKey,
} from "./session-key.ts";
import type { ObservedSessionList } from "./session-list-query.ts";
import { createSessionRosterProjection } from "./session-roster-projection.ts";
import { createSessionRowProvenance } from "./session-row-provenance.ts";
import {
  createExistingSessionMatcher,
  matchesExistingSession,
  type ParsedSessionChangedEvent,
  type SessionChangedRowResult,
} from "./session-row-reconcile.ts";
import {
  createSessionRunTerminalReconciler,
  reconcileSessionRunTerminal,
  type SessionRunTerminal,
} from "./session-run-terminal.ts";
import type {
  SessionConnectionOwner,
  SessionConnectionScope,
  SessionRowTarget,
  SessionRowEventListener,
  SessionRowListener,
} from "./session-types.ts";
import {
  projectSessionWindow,
  sessionCandidates,
  sessionWindowIndex,
} from "./session-window-index.ts";

type RegisteredRow = {
  target: SessionRowTarget;
  scope: SessionConnectionScope | null;
  readRevision: number;
  snapshot: {
    row: GatewaySessionRow | null;
    sessionId: string | null;
    hasObserved: boolean;
    retired: boolean;
  };
  listener: SessionRowListener;
  onInvalidate?: (reason?: string) => void;
  onEvent?: SessionRowEventListener;
  isValid: (sessionId: string) => boolean;
  decorate: (row: GatewaySessionRow) => GatewaySessionRow | null;
};
type SessionEventDelivery = {
  results: Map<RegisteredRow, SessionChangedRowResult>;
  deliver: (event: GatewayEventFrame, acceptsGeneration?: () => boolean) => void;
};

type RowProjection = (entry: { target: SessionRowTarget; row: GatewaySessionRow | null }) => {
  row: GatewaySessionRow | null;
  readRevision?: number;
  invalidate?: "now" | "later";
  retire?: boolean;
  eventResult?: SessionChangedRowResult;
};

export function createSessionRosterObservations(
  host: {
    connection: SessionConnectionOwner;
    observerError: () => string | null;
    readState: () => {
      result: SessionsListResult | null;
      agentId: string | null;
      resultCached?: boolean;
    };
    decorate: (
      result: SessionsListResult | null,
      owner: ObservedSessionList,
    ) => SessionsListResult | null;
  },
  lists: ReadonlyMap<string, ObservedSessionList>,
  onIssue: (request: Promise<unknown>) => void,
) {
  const provenance = createSessionRowProvenance();
  const { owner, identity, inheritRow, mergeRow, rowRevision, observeReadRow } = provenance;
  const registeredRows = new Set<RegisteredRow>();
  const invalidatedRows = new Map<RegisteredRow, string | undefined>();
  const refresh = createSessionEventRefreshCoordinator({
    active: true,
    refresh: async () => {
      const pending = [...invalidatedRows];
      invalidatedRows.clear();
      for (const [entry, reason] of pending) {
        if (isCurrent(entry)) {
          entry.onInvalidate?.(reason);
        }
      }
    },
  });
  const isAttached = (entry: RegisteredRow) =>
    registeredRows.has(entry) && entry.scope !== null && host.connection.isCurrent(entry.scope);
  const isCurrent = (entry: RegisteredRow) =>
    isAttached(entry) &&
    !entry.snapshot.retired &&
    (entry.snapshot.sessionId === null || entry.isValid(entry.snapshot.sessionId));
  const matchesTarget = (row: GatewaySessionRow, target: SessionRowTarget) => {
    const parsedAgent = parseAgentSessionKey(row.key)?.agentId;
    return (
      Boolean(row.sessionId?.trim()) &&
      areUiSessionKeysEquivalent(row.key, target.key) &&
      owner(row, target.agentId) === normalizeAgentId(target.agentId) &&
      (!parsedAgent ||
        !row.agentId ||
        normalizeAgentId(row.agentId) === normalizeAgentId(parsedAgent))
    );
  };
  const acceptsRow = (entry: RegisteredRow, row: GatewaySessionRow) =>
    isCurrent(entry) &&
    matchesTarget(row, entry.target) &&
    Boolean(row.sessionId && entry.isValid(row.sessionId)) &&
    (entry.snapshot.sessionId === null || entry.snapshot.sessionId === row.sessionId);
  let pendingKeys = new Set<string>();
  const captureHeldRows = (
    sessionIds?: ReadonlySet<string | undefined>,
    keys?: ReadonlySet<string>,
  ) => {
    const state = host.readState();
    const select = (result: SessionsListResult | null) => {
      if (!result || !keys) {
        return result?.sessions ?? [];
      }
      const { byKey } = sessionWindowIndex(result.sessions);
      if (keys.size === 1) {
        return byKey.get(keys.values().next().value!) ?? [];
      }
      const selected: GatewaySessionRow[] = [];
      for (const key of keys) {
        const rows = byKey.get(key);
        if (rows) {
          selected.push(...rows);
        }
      }
      return selected;
    };
    const primaryRows = indexRows(select(state.result), state.agentId, sessionIds);
    const observedRows = new Map<string, GatewaySessionRow[]>();
    const append = (row: GatewaySessionRow, agentId?: string | null) => {
      if (
        (sessionIds && !sessionIds.has(row.sessionId)) ||
        (state.resultCached && rowRevision(row) === 0)
      ) {
        return;
      }
      const key = identity(row, agentId);
      if (key) {
        let rows = observedRows.get(key);
        if (!rows) {
          rows = [];
          observedRows.set(key, rows);
        }
        rows.push(row);
      }
    };
    for (const entry of lists.values()) {
      if (entry.connectionEpoch === host.connection.capture()?.epoch) {
        for (const row of select(entry.snapshot.result)) {
          append(row, entry.snapshot.agentId);
        }
      }
    }
    for (const entry of registeredRows) {
      const row = entry.snapshot.row;
      if (
        row &&
        (!keys || keys.has(normalizeDefaultMainSessionAliasForUi(row.key))) &&
        isCurrent(entry)
      ) {
        append(row, entry.target.agentId);
      }
    }
    return { state, primaryRows, observedRows };
  };
  const { indexRows, merge, prepareProjection, projectFields, currentRow } =
    createSessionRosterProjection(provenance, captureHeldRows);
  const connection = host.connection;
  const captureEventDelivery = (scope: SessionConnectionScope | null): SessionEventDelivery => {
    const registrations = new Set([...registeredRows].filter(isCurrent));
    const results: SessionEventDelivery["results"] = new Map();
    return {
      results,
      deliver(event, acceptsGeneration) {
        for (const entry of registrations) {
          if (!scope || !connection.isCurrent(scope)) {
            return;
          }
          if (!entry.onEvent || !isAttached(entry)) {
            continue;
          }
          try {
            const recorded = results.get(entry);
            const result: Parameters<SessionRowEventListener>[1] =
              acceptsGeneration?.() === false
                ? { applied: false, generationRejected: true }
                : recorded && (isCurrent(entry) || recorded.deletedKey)
                  ? recorded
                  : { applied: false };
            entry.onEvent(event, result);
          } catch (error) {
            console.error("[sessions] event observer error:", error);
          }
        }
      },
    };
  };
  const stageManagedResults = (
    scope: SessionConnectionScope | null,
    project: (entry: ObservedSessionList) => SessionsListResult | null | undefined,
    projectRow?: RowProjection,
    {
      event,
      reason,
      withdraw,
    }: {
      event?: SessionEventDelivery;
      reason?: string;
      withdraw?: (target: SessionRowTarget, sessionId: string | null) => number | undefined;
    } = {},
  ) => {
    if (!scope || !host.connection.isCurrent(scope)) {
      return { changed: false, notify: () => {} };
    }
    const changedLists: ObservedSessionList[] = [];
    const changedRows: RegisteredRow[] = [];
    const invalidateNow: RegisteredRow[] = [];
    for (const entry of lists.values()) {
      if (!withdraw && entry.connectionEpoch !== scope.epoch) {
        continue;
      }
      const projected = project(entry);
      if (projected === undefined) {
        continue;
      }
      const result = withdraw ? projected : host.decorate(projected, entry);
      if (result !== entry.snapshot.result) {
        entry.snapshot = { ...entry.snapshot, result };
        changedLists.push(entry);
      }
    }
    for (const entry of registeredRows) {
      if (!isAttached(entry)) {
        continue;
      }
      if (withdraw) {
        const revision = withdraw(entry.target, entry.snapshot.sessionId);
        if (revision !== undefined && revision >= entry.readRevision && isCurrent(entry)) {
          entry.readRevision = revision;
          entry.snapshot = { ...entry.snapshot, row: null, hasObserved: true };
          changedRows.push(entry);
        }
        continue;
      }
      const projected = projectRow?.({ target: entry.target, row: entry.snapshot.row }) ?? {
        row: entry.snapshot.row,
      };
      const replacement =
        projected.row &&
        entry.snapshot.sessionId !== null &&
        projected.row.sessionId !== entry.snapshot.sessionId &&
        matchesTarget(projected.row, entry.target) &&
        entry.isValid(projected.row.sessionId ?? "") &&
        (projected.row.updatedAt ?? 0) >= (entry.snapshot.row?.updatedAt ?? 0);
      if (projected.retire || replacement) {
        entry.snapshot = { ...entry.snapshot, row: null, retired: true };
        invalidatedRows.delete(entry);
        changedRows.push(entry);
        continue;
      }
      if (!isCurrent(entry)) {
        continue;
      }
      if (projected.invalidate && entry.onInvalidate) {
        if (projected.invalidate === "later") {
          invalidatedRows.set(entry, reason);
          refresh.schedule();
        } else {
          invalidateNow.push(entry);
        }
      }
      if (projected.row && !acceptsRow(entry, projected.row)) {
        continue;
      }
      const row = projected.row ? entry.decorate(projected.row) : null;
      if (row && !matchesTarget(row, entry.target)) {
        continue;
      }
      if (row && projected.readRevision !== undefined) {
        entry.readRevision = Math.max(entry.readRevision, projected.readRevision);
      }
      if (row !== entry.snapshot.row || projected.eventResult?.deletedKey) {
        entry.snapshot = {
          row,
          sessionId: entry.snapshot.sessionId ?? row?.sessionId ?? null,
          hasObserved:
            entry.snapshot.hasObserved ||
            row !== null ||
            Boolean(projected.eventResult?.deletedKey),
          retired: Boolean(projected.eventResult?.deletedKey),
        };
        changedRows.push(entry);
      }
      if (projected.eventResult) {
        event?.results.set(entry, projected.eventResult);
      }
    }
    return {
      changed: changedLists.length > 0 || changedRows.length > 0,
      notify() {
        if (!host.connection.isCurrent(scope)) {
          return;
        }
        for (const entry of changedLists) {
          for (const listener of entry.listeners) {
            deliverToSessionListener(() => listener(entry.snapshot));
          }
        }
        for (const entry of changedRows) {
          if (isAttached(entry)) {
            deliverToSessionListener(() => {
              if (entry.snapshot.retired && event) {
                entry.listener(entry.snapshot.row, { eventPending: true });
              } else {
                entry.listener(entry.snapshot.row);
              }
            });
          }
        }
        for (const entry of invalidateNow) {
          if (isCurrent(entry)) {
            deliverToSessionListener(() => entry.onInvalidate?.(reason));
          }
        }
      },
    };
  };
  const stageObservedRows = (
    rows: readonly GatewaySessionRow[],
    scope: SessionConnectionScope | null,
    agentId?: string | null,
    issuedRevision?: number,
    managed = true,
  ) => {
    if (rows.length === 0) {
      return () => {};
    }
    for (const row of rows) {
      if (issuedRevision !== undefined) {
        observeReadRow(row, issuedRevision, agentId);
      }
    }
    const offered = registeredRows.size
      ? Map.groupBy(indexRows(rows, agentId).values(), (row) =>
          normalizeDefaultMainSessionAliasForUi(row.key),
        )
      : undefined;
    let qualifiedKeys: Set<string> | null | undefined;
    return stageManagedResults(
      scope,
      (entry) => {
        const current = entry.snapshot.result;
        if (qualifiedKeys === undefined && current && current.sessions[0]?.key !== rows[0]?.key) {
          const keys = new Set(rows.map((row) => normalizeSessionKeyForUiComparison(row.key)));
          qualifiedKeys = [...keys].every((key) => key.startsWith("agent:")) ? keys : null;
        }
        const keys = qualifiedKeys;
        if (
          keys &&
          current &&
          !current.sessions.some((row) => {
            const key = normalizeSessionKeyForUiComparison(row.key);
            return !key.startsWith("agent:") || keys.has(key);
          })
        ) {
          return undefined;
        }
        return merge(current, managed ? rows : [], entry.snapshot.agentId, agentId);
      },
      (entry) => {
        const matching = offered
          ?.get(normalizeDefaultMainSessionAliasForUi(entry.target.key))
          ?.find((row) => matchesTarget(row, entry.target));
        return {
          readRevision: matching && rowRevision(matching),
          row: matching
            ? entry.row && entry.row.sessionId === matching.sessionId
              ? mergeRow(entry.row, matching, entry.target.agentId)
              : matching
            : entry.row,
        };
      },
    ).notify;
  };
  const publishedRow = (
    matches: (row: GatewaySessionRow, agentId?: string | null) => boolean,
    key?: string,
  ) => {
    const candidates = (result: SessionsListResult | null) =>
      result && key ? sessionCandidates(result.sessions, key) : result?.sessions;
    const state = host.readState();
    const primary = candidates(state.result)?.find((row) => matches(row, state.agentId));
    if (primary) {
      return primary;
    }
    for (const entry of lists.values()) {
      const row = candidates(entry.snapshot.result)?.find((candidate) =>
        matches(candidate, entry.scope.agentId),
      );
      if (row) {
        return row;
      }
    }
    for (const entry of registeredRows) {
      if (
        isCurrent(entry) &&
        entry.snapshot.row &&
        matches(entry.snapshot.row, entry.target.agentId)
      ) {
        return entry.snapshot.row;
      }
    }
    return undefined;
  };
  const descriptions = createSessionDescribeReads({
    connection: host.connection,
    onIssue,
    canReuse: () => host.observerError() === null,
    currentRow: (params) =>
      publishedRow((row, agentId) =>
        matchesExistingSession(row, params.key, params.agentId ?? agentId ?? null),
      ),
  });
  const readState = host.readState;
  const observations = {
    descriptions,
    reset() {
      provenance.reset();
      pendingKeys.clear();
      registeredRows.clear();
      invalidatedRows.clear();
      refresh.reset();
      descriptions.clear();
    },
    registerRow(
      target: SessionRowTarget,
      listener: SessionRowListener,
      options: Pick<RegisteredRow, "isValid" | "decorate" | "onInvalidate" | "onEvent">,
    ) {
      const entry: RegisteredRow = {
        target,
        scope: host.connection.capture(),
        readRevision: 0,
        listener,
        ...options,
        snapshot: { row: null, sessionId: null, hasObserved: false, retired: false },
      };
      registeredRows.add(entry);
      return {
        seed: (row: GatewaySessionRow) =>
          stageManagedResults(
            entry.scope,
            () => undefined,
            (candidate) => ({ row: candidate.target === entry.target ? row : candidate.row }),
          ).notify(),
        current: () => (isCurrent(entry) ? entry.snapshot.row : null),
        sessionId: () => entry.snapshot.sessionId,
        readRevision: () => entry.readRevision,
        hasObserved: () => entry.snapshot.hasObserved,
        isCurrent: () => isCurrent(entry),
        acceptsRead: (row: GatewaySessionRow) => acceptsRow(entry, row),
        dispose: () => {
          registeredRows.delete(entry);
          invalidatedRows.delete(entry);
        },
      };
    },
    inheritRow,
    mergeRow,
    currentRow,
    publishedRow,
    observedRow: (key: string, agentId?: string | null) => {
      let ownerId: string | null | undefined;
      let matches: ((row: GatewaySessionRow) => boolean) | undefined;
      return publishedRow((row, ownerAgentId) => {
        if (!provenance.hasObservation(row)) {
          return false;
        }
        const selected = agentId ?? ownerAgentId ?? null;
        if (!matches || ownerId !== selected) {
          ownerId = selected;
          matches = createExistingSessionMatcher(key, selected);
        }
        return matches(row);
      }, key);
    },
    mergeRows: merge,
    projectFields,
    prepareProjection,
    prepareEventProjection(snapshots: readonly (ParsedSessionChangedEvent | null)[]) {
      const keys = pendingKeys;
      pendingKeys = new Set();
      for (const snapshot of snapshots) {
        if (!snapshot) {
          continue;
        }
        const { key } = snapshot[0];
        keys.add(normalizeDefaultMainSessionAliasForUi(key));
        if (isUiGlobalSessionKey(key)) {
          const addGlobals = (result: SessionsListResult | null) => {
            if (result) {
              for (const row of sessionWindowIndex(result.sessions).globals) {
                keys.add(normalizeDefaultMainSessionAliasForUi(row.key));
              }
            }
          };
          addGlobals(host.readState().result);
          for (const entry of lists.values()) {
            addGlobals(entry.snapshot.result);
          }
        }
      }
      const projection = prepareProjection(undefined, keys);
      return {
        projectFields: projection.projectFields,
        projectResult(result: SessionsListResult | null) {
          if (!result) {
            return null;
          }
          const sessions = projectSessionWindow(result.sessions, keys, projection.projectFields);
          return sessions === result.sessions ? result : { ...result, sessions };
        },
      };
    },
    projectRows: (rows: readonly GatewaySessionRow[]) => prepareProjection(rows).projectRows(rows),
    stageObservedRows,
    stageManagedResults,
    captureEventDelivery,
    rowRevision,
    hasLiveObservation: (row: GatewaySessionRow) =>
      host.connection.capture() !== null && provenance.hasObservation(row),
    bindOwner: (result: SessionsListResult | null, agentId?: string | null) => {
      for (const row of result?.sessions ?? []) {
        provenance.bindOwner(row, agentId);
      }
    },
    observeReadRow,
    observeClears: provenance.observeClears,
    observeReadRows: (
      rows: readonly GatewaySessionRow[],
      revision: number,
      agentId?: string | null,
      archived?: boolean | "all",
    ) => {
      for (const row of rows) {
        observeReadRow(row, revision, agentId, archived);
      }
    },
    stageRunTerminal(
      terminal: SessionRunTerminal,
      event: { scope: SessionConnectionScope | null; revision: number },
    ): { result: SessionsListResult | null; changed: boolean; notify: () => void } {
      const { projectFields: project } = prepareProjection();
      const observation = (
        agentId: string | null,
      ): NonNullable<Parameters<typeof createSessionRunTerminalReconciler>[1]> => ({
        agentId: (row) => owner(row, agentId),
        project: (row) => project(row, agentId),
        observe: (row, source) => {
          inheritRow(row, source);
          observeReadRow(row, event.revision, agentId);
        },
      });
      const reconcile = (result: SessionsListResult | null, agentId: string | null) =>
        result && reconcileSessionRunTerminal(result, terminal, observation(agentId));
      const state = readState();
      const result = reconcile(state.result, state.agentId);
      const staged = stageManagedResults(
        event.scope,
        (entry) => reconcile(entry.snapshot.result, entry.snapshot.agentId),
        (entry) => {
          const matches = terminal.sessionKeys.some((key) => {
            const agentId = parseAgentSessionKey(key)?.agentId ?? terminal.agentId;
            return Boolean(
              agentId &&
              areUiSessionKeysEquivalent(key, entry.target.key) &&
              normalizeAgentId(agentId) === normalizeAgentId(entry.target.agentId),
            );
          });
          return {
            row:
              entry.row && matches
                ? createSessionRunTerminalReconciler(
                    terminal,
                    observation(entry.target.agentId),
                  )(entry.row)
                : entry.row,
            ...(!entry.row && matches ? { invalidate: "now" as const } : {}),
          };
        },
      );
      return { result, changed: result !== state.result || staged.changed, notify: staged.notify };
    },
    copyRow: (row: GatewaySessionRow, patch: Partial<GatewaySessionRow>) =>
      inheritRow({ ...row, ...patch }, row),
    captureReconciliation(revision: number) {
      const scope = host.connection.capture();
      return {
        scope,
        revision,
        observe: (row: GatewaySessionRow, agentId?: string | null) =>
          observeReadRow(
            row,
            revision,
            agentId,
            provenance.hasObservation(row) ? undefined : "all",
          ),
        isCurrent: () => scope !== null && host.connection.isCurrent(scope),
        stage: (row: GatewaySessionRow, agentId?: string | null) =>
          stageObservedRows([row], scope, agentId, revision),
      };
    },
    accept(
      result: SessionsListResult | null,
      previous: ReturnType<typeof host.readState>,
      agentId?: string | null,
    ) {
      const presented = reconcileRosterPresentationMetadata(
        result,
        previous.resultCached ? null : previous.result,
      );
      observations.inherit(presented, result, agentId);
      if (!presented) {
        return null;
      }
      const projected = prepareProjection(presented.sessions).projectRows(
        presented.sessions,
        (row) => pendingKeys.add(normalizeDefaultMainSessionAliasForUi(row.key)),
      );
      const accepted = projectSessionResultRows(presented, projected);
      if (accepted) {
        sessionWindowIndex(accepted.sessions);
      }
      return accepted;
    },
    inherit(
      result: SessionsListResult | null,
      previous: SessionsListResult | null,
      agentId?: string | null,
    ) {
      if (!result || result.sessions === previous?.sessions) {
        return;
      }
      let previousRows: ReturnType<typeof indexRows> | undefined;
      for (const row of result.sessions) {
        if (rowRevision(row) > 0) {
          continue;
        }
        previousRows ??= indexRows(previous?.sessions ?? [], agentId);
        inheritRow(row, previousRows.get(identity(row, agentId) ?? ""));
      }
    },
  };
  return observations;
}

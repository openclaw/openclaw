import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isCronRunSessionKey } from "../../../../src/sessions/session-key-utils.ts";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.ts";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { SessionArchivedFilter } from "./navigation.ts";
import {
  mapSessionResultRows,
  reconcileParsedSessionChanged,
  reconcileSessionHistory,
  reconcileSessionRow,
  type SessionChangedResult,
  type SessionReconcileOptions,
} from "./reconcile.ts";
import type { createSessionDeletions } from "./session-deletions.ts";
import type { createSessionGitHubPublication } from "./session-github-publication.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
  uiSessionEventMatches,
} from "./session-key.ts";
import type { createSessionMutations } from "./session-mutations.ts";
import type { SessionPatchRowFact } from "./session-pending-rows.ts";
import type { createSessionPermissionProjection } from "./session-permission-projection.ts";
import type { createSessionRosterRefresh } from "./session-roster-refresh.ts";
import {
  hasUnconfirmedChildLinks,
  parseSessionChangedEvent,
  reconcileParsedSessionChangedRow,
  sessionChangedSnapshots,
  type SessionChangedEventInfo,
} from "./session-row-reconcile.ts";
import type { createSessionThinkingClaims } from "./session-thinking-claims.ts";
import type {
  SessionConnectionOwner,
  SessionGateway,
  SessionListScope,
  SessionRowEventListener,
  SessionRowListener,
  SessionRowObservation,
  SessionRowTarget,
  SessionState,
} from "./session-types.ts";

type Host = {
  readState: () => SessionState;
  publish: (state: SessionState) => void;
  withdraw: (
    without: (
      result: SessionsListResult | null,
      agentId: string | null,
    ) => SessionsListResult | null,
  ) => void;
  connection: SessionConnectionOwner;
  snapshot: () => SessionGateway["snapshot"];
  permissions: Pick<
    ReturnType<typeof createSessionPermissionProjection>,
    "observeEventRow" | "applyRow" | "reconcileRow"
  >;
  mutations: Pick<
    ReturnType<typeof createSessionMutations>,
    | "observeArchiveState"
    | "observeArchiveRead"
    | "confirmArchiveState"
    | "applyRow"
    | "observePendingFields"
  >;
  thinkingClaims: Pick<ReturnType<typeof createSessionThinkingClaims>, "observeEvent">;
  decorate: (result: SessionsListResult | null) => SessionsListResult | null;
  deletions: Pick<
    ReturnType<typeof createSessionDeletions>,
    "acceptsGeneration" | "deletionState" | "isWithdrawn" | "observe" | "withdrawReads"
  >;
  githubPublication: Pick<
    ReturnType<typeof createSessionGitHubPublication>,
    "observeRows" | "observeEvent"
  >;
  roster: Pick<
    ReturnType<typeof createSessionRosterRefresh>,
    "captureReconciliation" | "invalidateManagedLists" | "observations"
  >;
};

export function createSessionReconciliation(host: Host) {
  const createReadRowProjection =
    (
      row: GatewaySessionRow,
      observation: ReturnType<Host["roster"]["captureReconciliation"]> | undefined,
      agentId: string | null,
      onHistory?: (row: GatewaySessionRow) => void,
    ) =>
    (accepted: GatewaySessionRow) => {
      const alreadyObserved = host.roster.observations.hasLiveObservation(row);
      observation?.observe(row, agentId);
      const inherited = host.roster.observations.inheritRow(accepted, row);
      const admitted = observation
        ? host.permissions.reconcileRow(inherited, observation.revision, agentId)
        : inherited;
      onHistory?.(admitted);
      const projected = host.roster.observations.projectFields(
        admitted,
        agentId,
        Boolean(onHistory),
      );
      if (observation && !alreadyObserved) {
        host.mutations.observeArchiveRead(row);
        host.mutations.observePendingFields(row, agentId);
      }
      return projected;
    };
  const capturePatchFields = (target: SessionRowTarget & { sessionId: string }) => {
    const captured = host.roster.captureReconciliation();
    const owned = { ...target, key: target.key.trim(), agentId: normalizeAgentId(target.agentId) };
    const validTarget = Boolean(owned.key && target.agentId.trim() && owned.sessionId.trim());
    return (fact: SessionPatchRowFact): void => {
      const current = () =>
        captured.isCurrent() &&
        host.deletions.acceptsGeneration(owned.key, owned.sessionId, owned.agentId) &&
        !host.deletions.deletionState(owned.key, owned.agentId, owned.sessionId);
      if (
        !validTarget ||
        !fact.agentId.trim() ||
        !areUiSessionKeysEquivalent(fact.key, owned.key) ||
        normalizeAgentId(fact.agentId) !== owned.agentId ||
        fact.sessionId !== owned.sessionId ||
        !current()
      ) {
        return;
      }
      const observed = host.roster.observations.observedRow(owned.key, owned.agentId);
      if (
        observed?.sessionId === owned.sessionId &&
        fact.updatedAt !== null &&
        observed.updatedAt != null &&
        fact.updatedAt < observed.updatedAt
      ) {
        return;
      }
      const fields = Object.keys(fact.fields);
      let matchedArchiveRow = false;
      let archiveChanged = false;
      const confirmArchive = (
        row: Pick<GatewaySessionRow, "archived" | "archivedAt" | "archivedBy" | "archiveReason">,
      ) => {
        archiveChanged =
          host.mutations.confirmArchiveState(owned.key, row.archived === true, {
            sessionId: owned.sessionId,
            archivedAt: row.archivedAt,
            archivedBy: row.archivedBy,
            archiveReason: row.archiveReason,
            updatedAt: fact.updatedAt,
          }) || archiveChanged;
      };
      const reconcileRow = (row: GatewaySessionRow, ownerAgentId?: string | null) => {
        const parsedAgentId = parseAgentSessionKey(row.key)?.agentId;
        const sourceAgentId = parsedAgentId ?? row.agentId ?? ownerAgentId;
        if (
          !sourceAgentId ||
          normalizeAgentId(sourceAgentId) !== owned.agentId ||
          (parsedAgentId &&
            row.agentId &&
            normalizeAgentId(row.agentId) !== normalizeAgentId(parsedAgentId)) ||
          !areUiSessionKeysEquivalent(row.key, owned.key) ||
          row.sessionId !== owned.sessionId
        ) {
          return row;
        }
        const source = {
          ...row,
          ...fact.fields,
          ...(fact.updatedAt !== null ? { updatedAt: fact.updatedAt } : {}),
        };
        host.roster.observations.inheritRow(source, row);
        host.roster.observations.observeReadRow(
          source,
          Math.max(captured.revision, fact.readCutoff ?? 0),
          owned.agentId,
        );
        host.roster.observations.observeClears(source, fields);
        const projected = source;
        if ("archived" in fact.fields) {
          matchedArchiveRow = true;
          confirmArchive(projected);
        }
        host.mutations.observePendingFields(source, owned.agentId, fields);
        return projected;
      };
      const reconcileResult = (result: SessionsListResult | null, agentId?: string | null) =>
        mapSessionResultRows(result, (row) => reconcileRow(row, agentId));
      const state = host.readState();
      const result = reconcileResult(state.result, state.agentId);
      const staged = host.roster.observations.stageManagedResults(
        captured.scope,
        (entry) => reconcileResult(entry.snapshot.result, entry.snapshot.agentId),
        (entry) => ({
          row: entry.row ? reconcileRow(entry.row, entry.target.agentId) : null,
        }),
      );
      if (!current()) {
        return;
      }
      if (!matchedArchiveRow && "archived" in fact.fields) {
        confirmArchive(fact.fields);
      }
      if (result !== state.result || archiveChanged) {
        host.publish({ ...state, result: host.decorate(result) });
      }
      staged.notify();
    };
  };
  const reconcile = (
    row: GatewaySessionRow | undefined,
    defaults?: SessionsListResult["defaults"],
    options?: SessionReconcileOptions & { sourceListScope?: SessionListScope },
    observation?: ReturnType<Host["roster"]["captureReconciliation"]>,
  ): boolean | "defaults-only" => {
    const state = host.readState();
    const historyAgentId =
      row?.agentId ??
      (isUiGlobalSessionKey(row?.key) ? options?.selectedGlobalAgentId : undefined) ??
      options?.resultAgentId ??
      state.agentId;
    if (observation && !observation.isCurrent()) {
      return false;
    }
    if (
      row &&
      ((observation &&
        host.deletions.isWithdrawn(
          { key: row.key, agentId: historyAgentId },
          observation.revision,
        )) ||
        !host.deletions.acceptsGeneration(row.key, row.sessionId, historyAgentId) ||
        host.deletions.deletionState(row.key, historyAgentId, row.sessionId))
    ) {
      return false;
    }
    let history: GatewaySessionRow | undefined;
    const projectReadRow =
      row &&
      createReadRowProjection(row, observation, historyAgentId, (admitted) => {
        history = admitted;
      });
    let observedKey: string | undefined;
    const normalized = reconcileSessionHistory(
      state.result,
      row,
      defaults,
      options,
      false,
      row
        ? {
            observe: (accepted) => {
              observedKey = accepted.key;
            },
            isProvisional: (existing) =>
              state.resultCached === true &&
              (Boolean(observation) || host.roster.observations.rowRevision(row) > 0) &&
              host.roster.observations.rowRevision(existing) === 0,
            project: projectReadRow,
          }
        : undefined,
    );
    const result = host.decorate(normalized);
    const accepted =
      observedKey &&
      result?.sessions.find((candidate) => areUiSessionKeysEquivalent(candidate.key, observedKey));
    const observed =
      accepted ||
      (row && observation
        ? reconcileSessionRow(
            row,
            host.roster.observations.currentRow(row, historyAgentId),
            {
              resultAgentId: historyAgentId,
              selectedGlobalAgentId: historyAgentId,
              archivedFilter: "all",
            },
            { project: projectReadRow },
          ).admittedRow
        : undefined);
    const notify = observed ? observation?.stage(history ?? observed, historyAgentId) : undefined;
    if (observed) {
      host.githubPublication.observeRows([observed], historyAgentId);
    }
    const agentId = options?.resultAgentId?.trim()
      ? normalizeAgentId(options.resultAgentId)
      : state.agentId;
    const rowsChanged = result?.sessions !== state.result?.sessions;
    if (result !== state.result || agentId !== state.agentId) {
      host.publish({ ...state, result, agentId });
    }
    notify?.();
    if (row && rowsChanged) {
      host.roster.invalidateManagedLists(
        parseAgentSessionKey(row.key)?.agentId ?? historyAgentId,
        accepted || row,
        options?.sourceListScope,
        observation?.revision,
      );
    }
    return true;
  };

  const observeRow = (
    target: SessionRowTarget,
    listener: SessionRowListener,
    options?: {
      onInvalidate?: (reason?: string) => void;
      onEvent?: SessionRowEventListener;
      withdrawOnAbsence?: boolean;
    },
  ): SessionRowObservation => {
    const { roster, deletions } = host;
    if (!target.key.trim() || !target.agentId.trim()) {
      throw new Error("A session row observation requires a session key and explicit agent.");
    }
    const owned = { key: target.key.trim(), agentId: normalizeAgentId(target.agentId) };
    const registration = roster.observations.registerRow(owned, listener, {
      onInvalidate: options?.onInvalidate,
      onEvent: options?.onEvent,
      isValid: (sessionId) => deletions.acceptsGeneration(owned.key, sessionId, owned.agentId),
      decorate: (row) =>
        deletions.deletionState(row.key, owned.agentId, row.sessionId)
          ? null
          : host.mutations.applyRow(
              host.permissions.applyRow(row, roster.observations.rowRevision(row), owned.agentId),
              owned.agentId,
            ),
    });
    const matchesTarget = (
      row: Pick<GatewaySessionRow, "key" | "agentId">,
      agentId?: string | null,
    ) => {
      const source = parseAgentSessionKey(row.key)?.agentId ?? row.agentId ?? agentId;
      return Boolean(
        source &&
        areUiSessionKeysEquivalent(row.key, owned.key) &&
        normalizeAgentId(source) === owned.agentId,
      );
    };
    const held = roster.observations.publishedRow(
      (row, agentId) =>
        matchesTarget(row, agentId) &&
        roster.observations.hasLiveObservation(row) &&
        deletions.acceptsGeneration(row.key, row.sessionId, owned.agentId),
    );
    if (held) {
      registration.seed(held);
    }
    return {
      get row() {
        return registration.current();
      },
      get sessionId() {
        return registration.sessionId();
      },
      get hasObserved() {
        return registration.hasObserved();
      },
      isCurrent: registration.isCurrent,
      dispose: registration.dispose,
      captureReconcile(request) {
        const captured = roster.captureReconciliation(request);
        return (row, displayedId) => {
          if (!registration.isCurrent() || !captured.isCurrent()) {
            return { status: "retired" };
          }
          if (row) {
            if (
              !registration.acceptsRead(row) ||
              deletions.isWithdrawn(owned, captured.revision) ||
              deletions.deletionState(row.key, owned.agentId, row.sessionId) ||
              !captured.isCurrent()
            ) {
              return { status: "current", row: registration.current() };
            }
            const previous = roster.observations.currentRow(row, owned.agentId);
            const reduced = reconcileSessionRow(
              row,
              previous,
              {
                resultAgentId: owned.agentId,
                selectedGlobalAgentId: owned.agentId,
                archivedFilter: "all",
              },
              {
                isProvisional: (existing) => roster.observations.rowRevision(existing) === 0,
                project: createReadRowProjection(row, captured, owned.agentId),
              },
            );
            if (reduced.admittedRow) {
              const accepted = reduced.admittedRow;
              const notify = captured.stage(accepted, owned.agentId);
              const state = host.readState();
              const result = roster.observations.mergeRows(
                state.result,
                [accepted],
                state.agentId,
                owned.agentId,
              );
              host.githubPublication.observeRows([accepted], owned.agentId);
              if (result !== state.result) {
                host.publish({ ...state, result: host.decorate(result) });
              }
              notify();
            }
          } else if (captured.revision > registration.readRevision()) {
            let id: string | undefined;
            if (options?.withdrawOnAbsence) {
              id = deletions.withdrawReads(owned, registration.sessionId() ?? displayedId ?? null);
              roster.observations.descriptions.withdraw(matchesTarget, id);
              if (row === null && !id) {
                return { status: "current", row: null };
              }
            }
            const without = (result: SessionsListResult | null, agentId?: string | null) => {
              const sessions = result?.sessions.filter(
                (candidate) => candidate.sessionId !== id || !matchesTarget(candidate, agentId),
              );
              return result && sessions && sessions.length !== result.sessions.length
                ? { ...result, sessions, count: sessions.length }
                : result;
            };
            const staged = roster.observations.stageManagedResults(
              captured.scope,
              ({ snapshot }) => (id ? without(snapshot.result, snapshot.agentId) : undefined),
              undefined,
              {
                withdraw: (candidate, sessionId) =>
                  candidate === owned ||
                  (options?.withdrawOnAbsence &&
                    (!sessionId || sessionId === id) &&
                    matchesTarget(candidate))
                    ? captured.revision
                    : undefined,
              },
            );
            if (id) {
              host.withdraw(without);
            }
            staged.notify();
          }
          return registration.isCurrent()
            ? { status: "current", row: registration.current() }
            : { status: "retired" };
        };
      },
    };
  };

  const reconcileChangedEvent = (
    payload: unknown,
    eventObservation: ReturnType<ReturnType<typeof createSessionRosterRefresh>["captureEvent"]>,
    primaryArchivedFilter?: SessionArchivedFilter,
  ): {
    eventInfo: SessionChangedEventInfo | null;
    reconciled: SessionChangedResult;
    claimChanged?: boolean;
    notifyManaged?: () => void;
    notifyEvent?: (event: GatewayEventFrame) => void;
  } => {
    const {
      roster,
      connection,
      deletions,
      githubPublication,
      permissions,
      mutations,
      thinkingClaims,
    } = host;
    const state = host.readState();
    const primary = parseSessionChangedEvent(payload);
    const eventInfo = primary?.[0] ?? null;
    const eventIsCurrent = () =>
      (!eventObservation.scope || connection.isCurrent(eventObservation.scope)) &&
      (!eventInfo ||
        deletions.acceptsGeneration(
          eventInfo.key,
          eventInfo.sessionId,
          eventInfo.agentId ?? state.agentId,
        ));
    const notifyEvent = (event: GatewayEventFrame) =>
      eventObservation.deliver(event, eventIsCurrent);
    const staleEvent = () => {
      const reconciled: SessionChangedResult = { applied: false, result: host.readState().result };
      return {
        eventInfo: null,
        reconciled,
        notifyEvent,
      };
    };
    if (!eventIsCurrent()) {
      return staleEvent();
    }
    // Keep a malformed primary in slot zero so an ancestor cannot take its place.
    const snapshots = sessionChangedSnapshots(payload).map((snapshot) =>
      snapshot === payload ? primary : parseSessionChangedEvent(snapshot),
    );
    const previous = state.result;
    const envelope = asNullableRecord(payload);
    const invalidationReason = normalizeOptionalString(envelope?.reason);
    githubPublication.observeEvent(payload);
    const selectedSessionKey = host.snapshot().sessionKey?.trim();
    const archivesSelectedSession =
      eventInfo?.archived === true &&
      Boolean(
        selectedSessionKey &&
        uiSessionEventMatches(
          {
            assistantAgentId: host.snapshot().assistantAgentId,
            hello: host.snapshot().hello,
            sessionKey: selectedSessionKey,
          },
          eventInfo.key,
          eventInfo.agentId,
        ),
      );
    const effectiveFilter = (filter: SessionArchivedFilter = "active") =>
      archivesSelectedSession ? "all" : filter;
    let admittedDescriptorResult:
      | Pick<SessionChangedResult, "applied" | "key" | "row" | "deletedKey">
      | undefined;
    let admittedRosterResult: Omit<SessionChangedResult, "result"> | undefined;
    const projection = roster.observations.prepareEventProjection(snapshots);
    const projectEventFields = (
      admitted: GatewaySessionRow,
      previousRow: GatewaySessionRow,
      fields: readonly string[],
      ownerAgentId: string | null,
      rowInfo: SessionChangedEventInfo,
      descriptor = false,
    ) => {
      const corrected = rowInfo.hasPermissionMode
        ? permissions.observeEventRow(admitted, previousRow, rowInfo, ownerAgentId)
        : admitted;
      roster.observations.inheritRow(corrected, previousRow);
      const descriptorLinks = descriptor && fields.includes("childSessions");
      const source = roster.observations.inheritRow({ ...corrected }, corrected);
      roster.observations.observeReadRow(
        source,
        eventObservation.revision,
        ownerAgentId,
        descriptorLinks ? "all" : undefined,
        rowInfo.snapshotAt,
      );
      roster.observations.observeClears(source, fields, descriptorLinks ? undefined : previousRow);
      const projected = projection.projectFields(source, ownerAgentId);
      if (rowInfo.archived !== null || fields.includes("archived")) {
        mutations.observeArchiveState(projected.key, projected.archived === true, projected);
      }
      mutations.observePendingFields(source, ownerAgentId, fields);
      return projected;
    };
    const reconcileResult = (
      held: SessionsListResult | null,
      ownerAgentId: string | null,
      archivedFilter: SessionArchivedFilter,
    ) => {
      const current = projection.projectResult(held);
      const result = reconcileParsedSessionChanged(
        current,
        snapshots,
        { resultAgentId: ownerAgentId, archivedFilter: effectiveFilter(archivedFilter) },
        (row, previousRow, fields, rowInfo) => {
          const uncertain = hasUnconfirmedChildLinks(
            previousRow,
            row.childSessions,
            archivedFilter,
            eventInfo,
          );
          const links = uncertain ? previousRow.childSessions : row.childSessions;
          const removeChild =
            archivedFilter !== "all" &&
            eventInfo?.archived != null &&
            eventInfo.archived !== (archivedFilter === "archived") &&
            links !== undefined &&
            links.includes(eventInfo.key);
          const childSessions = removeChild ? links.filter((key) => key !== eventInfo.key) : links;
          return projectEventFields(
            childSessions === row.childSessions ? row : { ...row, childSessions },
            previousRow,
            uncertain && !removeChild
              ? fields.filter((field) => field !== "childSessions")
              : fields,
            rowInfo.agentId ?? ownerAgentId,
            rowInfo,
          );
        },
        (info) =>
          deletions.acceptsGeneration(info.key, info.sessionId, info.agentId ?? ownerAgentId),
      );
      if (!admittedRosterResult && result.admittedRow) {
        const { result: _result, ...facts } = result;
        admittedRosterResult = facts;
      }
      return result;
    };
    const primaryFilter = primaryArchivedFilter ?? "active";
    const reconciled = reconcileResult(previous, state.agentId, primaryFilter);
    const staged = roster.observations.stageManagedResults(
      eventObservation.scope,
      (entry) => {
        const { result, agentId } = entry.snapshot;
        if (entry.scope.unreadAgentsOnly) {
          const row = asNullableRecord(envelope?.session);
          const id = eventInfo && parseAgentSessionKey(eventInfo.key)?.agentId;
          if (
            result?.unreadAgentIds &&
            id &&
            row?.unread === true &&
            row.archived !== true &&
            row.isDock !== true &&
            row.incognito !== true &&
            eventInfo &&
            eventInfo.reason !== "delete" &&
            eventInfo.sessionId &&
            !isCronRunSessionKey(eventInfo.key) &&
            !isIncognitoSessionKey(eventInfo.key) &&
            (eventInfo.snapshotAt === undefined || eventInfo.snapshotAt >= result.ts) &&
            Array.isArray(envelope?.ancestorSessions) &&
            !result.unreadAgentIds.includes(id)
          ) {
            return { ...result, unreadAgentIds: [...result.unreadAgentIds, id].toSorted() };
          }
          return result;
        }
        const filter = entry.scope.archivedFilter ?? "active";
        return result === previous && agentId === state.agentId && filter === primaryFilter
          ? reconciled.result
          : reconcileResult(result, agentId, filter).result;
      },
      (entry) => {
        if (!eventInfo && invalidationReason === "runner-availability") {
          return { row: entry.row, invalidate: "now" };
        }
        const snapshot = snapshots.find((candidate) => {
          const info = candidate?.[0];
          const agentId = info?.agentId ?? parseAgentSessionKey(info?.key)?.agentId;
          return (
            info &&
            agentId &&
            areUiSessionKeysEquivalent(info.key, entry.target.key) &&
            normalizeAgentId(agentId) === entry.target.agentId &&
            deletions.acceptsGeneration(info.key, info.sessionId, agentId)
          );
        });
        if (!snapshot) {
          return { row: entry.row };
        }
        const [rowInfo, event] = snapshot;
        if (!entry.row) {
          return {
            row: null,
            eventResult: admittedRosterResult,
            invalidate: "now",
          };
        }
        if (rowInfo.sessionId && rowInfo.sessionId !== entry.row.sessionId) {
          return {
            row: entry.row,
            retire: rowInfo.updatedAt !== null && rowInfo.updatedAt >= (entry.row.updatedAt ?? 0),
          };
        }
        const current = projection.projectFields(entry.row, entry.target.agentId);
        const reduced = reconcileParsedSessionChangedRow(
          current,
          snapshot,
          {
            resultAgentId: entry.target.agentId,
            selectedGlobalAgentId: entry.target.agentId,
            archivedFilter: "all",
          },
          (row, previousRow, fields) =>
            projectEventFields(row, previousRow, fields, entry.target.agentId, rowInfo, true),
        );
        if (event === payload && (reduced.admittedRow || reduced.deletedKey)) {
          admittedDescriptorResult ??= reduced;
        }
        return {
          row: reduced.row ?? null,
          eventResult: reduced,
          ...(!reduced.deletedKey &&
          (!reduced.admittedRow || !Array.isArray(event.ancestorSessions))
            ? {
                invalidate:
                  reduced.admittedRow && asNullableRecord(event.session)
                    ? ("later" as const)
                    : ("now" as const),
              }
            : {}),
        };
      },
      { event: eventObservation, reason: invalidationReason },
    );
    const claimChanged = thinkingClaims.observeEvent(
      eventInfo?.reason === "delete"
        ? reconciled
        : (admittedRosterResult ?? admittedDescriptorResult ?? reconciled),
      eventInfo,
    );
    if (
      eventInfo &&
      (eventInfo.reason !== "delete" || reconciled.deletedKey || !eventInfo.sessionId)
    ) {
      deletions.observe(eventInfo);
    }
    if (!eventIsCurrent()) {
      return staleEvent();
    }
    return {
      eventInfo,
      reconciled,
      claimChanged,
      notifyManaged: staged.notify,
      notifyEvent,
    };
  };

  return {
    capturePatchFields,
    reconcile,
    reconcileChangedEvent,
    observeRow,
    captureReconcile(this: void) {
      const observation = host.roster.captureReconciliation();
      return (
        row: GatewaySessionRow | undefined,
        defaults?: SessionsListResult["defaults"],
        options?: SessionReconcileOptions & { sourceListScope?: SessionListScope },
      ) => reconcile(row, defaults, options, observation);
    },
  };
}

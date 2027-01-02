import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  patchWorkboardSessionsBoardSpec,
  type WorkboardSessionFacts,
  type WorkboardSessionsBoard,
  type WorkboardSessionsBoardMoveResult,
  type WorkboardSessionsBoardRead,
  type WorkboardSessionsBoardView,
  type WorkboardSessionsColumn,
} from "@openclaw/workboard-contract";
import { getDatabaseEngineInput } from "openclaw/plugin-sdk/database-engine-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import {
  filterReadableSessionFacts,
  presentWorkboardBoard,
  requireReadableSessionReferences,
  SESSION_REFERENCE_FIELDS,
  sessionReferenceKeys,
  type SessionReferenceEdits,
  type SessionReferenceReader,
} from "./sessions-board-references.js";
import type { WorkboardBoardStore } from "./store-boards.js";
import { readForWorkboardMutation } from "./store-runtime.js";

function sessionMatchesColumn(
  facts: WorkboardSessionFacts,
  column: WorkboardSessionsColumn,
): boolean {
  if (!column.match) {
    return false;
  }
  const rules = Array.isArray(column.match) ? column.match : [column.match];
  return rules.some(
    (match) =>
      (match.health === undefined ||
        (facts.observerDigest !== undefined &&
          match.health.includes(facts.observerDigest.health))) &&
      (match.run === undefined || match.run.includes(facts.run)) &&
      (match.archived === undefined || match.archived === facts.archived) &&
      (match.pullRequest === undefined ||
        (!facts.pullRequestsUnavailable &&
          (facts.pullRequests.length === 0
            ? match.pullRequest.includes("none")
            : facts.pullRequests.some((pr) => match.pullRequest?.includes(pr.state))))),
  );
}

function sessionsBoardFallback(board: WorkboardSessionsBoard): WorkboardSessionsColumn {
  const column = board.sessions.columns.find((entry) => entry.fallback);
  if (!column) {
    throw new Error("Sessions board requires a fallback column.");
  }
  return column;
}

type Gateway = Pick<
  OpenClawPluginApi["runtime"]["gateway"],
  "readSessionFacts" | "subscribeSessionChanges" | "withSessionFacts"
>;
type SessionsBoardServiceParams = {
  store: WorkboardBoardStore;
  gateway: Gateway;
};
type CallerAuthority = {
  assertCurrent: () => void;
  canRead?: SessionReferenceReader;
};
type Operations = {
  read: (
    boardId: string,
    view?: WorkboardSessionsBoardView,
    caller?: CallerAuthority,
  ) => Promise<WorkboardSessionsBoardRead>;
  update: (
    boardId: string,
    patch: unknown,
    caller?: CallerAuthority,
  ) => Promise<WorkboardSessionsBoard>;
  move: (
    boardId: string,
    sessionKey: string,
    columnId: string,
    caller?: CallerAuthority,
  ) => Promise<WorkboardSessionsBoardMoveResult>;
};
export type WorkboardSessionsBoardService = OpenClawPluginService &
  Operations & { stop: () => Promise<void> };
type Owner = Operations & { cancel: () => void; stop: () => Promise<void> };
type SourceSnapshot = Parameters<Parameters<Gateway["withSessionFacts"]>[1]>[0];
type SourceRow = SourceSnapshot["sessions"][number];
type Placements = Awaited<ReturnType<WorkboardBoardStore["listSessionPlacements"]>>;
type CachedFacts = {
  source: SourceRow;
  facts: WorkboardSessionFacts;
  stale?: boolean;
  pin?: Placements[number];
  row?: WorkboardSessionsBoardRead["sessions"][number];
};
type PreparedProjection = {
  read: Promise<{ snapshot: WorkboardSessionsBoardRead; complete: boolean }>;
  revision: WorkboardBoardStore["sessionsRevision"];
  sourceRevision: string;
  board: WorkboardSessionsBoard;
  expires: number;
  retryAt: number;
  facts?: Map<string, CachedFacts>;
  placements?: Placements;
};

function activeState() {
  return resolveGlobalSingleton<{ owner?: Owner }>(
    Symbol.for("openclaw.workboard.sessionsBoardService"),
    () => ({}),
    (state) => {
      state.owner?.cancel();
      state.owner = undefined;
    },
  );
}

function sessionSelection(board: WorkboardSessionsBoard, view?: WorkboardSessionsBoardView) {
  const scope = board.sessions.scope;
  return {
    configuredAgentsOnly: true,
    includeGlobal: false,
    includeUnknown: false,
    excludeDock: true,
    ...(board.sessions.scope?.includeAutomation ? {} : { excludeCron: true, excludeSystem: true }),
    ...(board.sessions.scope?.includeSubagents === false ? { excludeSubagents: true } : {}),
    archived: board.sessions.scope?.includeArchived ? ("all" as const) : false,
    sortBy: "activity" as const,
    ...(scope?.includeSessionKeys !== undefined ? { sessionKeys: scope.includeSessionKeys } : {}),
    ...(scope?.group !== undefined ? { group: scope.group } : {}),
    ...(scope?.projectId ? { projectId: scope.projectId } : {}),
    ...(scope?.titleContains ? { titleContains: scope.titleContains } : {}),
    activeMinutes: Math.max(1, Math.ceil((board.sessions.scope?.maxAgeHours ?? 72) * 60)),
    ...(board.sessions.scope?.agentIds?.length === 1
      ? { agentId: board.sessions.scope.agentIds[0] }
      : {}),
    ...view,
  };
}

function inScope(
  facts: WorkboardSessionFacts,
  board: WorkboardSessionsBoard,
  now: number,
  view?: WorkboardSessionsBoardView,
) {
  const scope = board.sessions.scope;
  return (
    facts.key !== board.sessions.agentSessionKey &&
    (!scope?.agentIds?.length || scope.agentIds.includes(facts.agentId)) &&
    (!view?.agentId || facts.agentId === view.agentId) &&
    (scope?.includeArchived === true || !facts.archived) &&
    facts.lastActivityAt >= now - (scope?.maxAgeHours ?? 72) * 3_600_000
  );
}

function createOwner(
  params: SessionsBoardServiceParams,
  context: ParametersOfStart,
  isCurrent: () => boolean,
): Owner {
  let readiness: Promise<void> | undefined;
  const ensureReady = () => {
    if (readiness) {
      return readiness;
    }
    readiness = params.store.repairSessionPlacements().then((repaired) => {
      if (repaired.placements) {
        context.logger.info(
          `Sessions board removed ${repaired.placements} non-operator placements.`,
        );
      }
      if (repaired.boards) {
        context.logger.info(`Sessions board updated default rules on ${repaired.boards} boards.`);
      }
      if (isCurrent()) {
        context.serviceHealth?.clearFailure();
      }
    });
    void readiness.catch((error: unknown) => {
      readiness = undefined;
      if (isCurrent()) {
        context.serviceHealth?.reportFailure(error);
        context.logger.error(`Sessions board initialization failed: ${String(error)}`);
      }
    });
    return readiness;
  };
  void ensureReady();
  const lastKnown = new Map<string, CachedFacts>();
  const projections = new Map<string, PreparedProjection>();
  const boards = new Map<string, Promise<WorkboardSessionsBoard>>();
  let revision = params.store.sessionsRevision;
  let stopped = false;
  let hasRead = false;
  let factsFailureLogged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimerAt = Infinity;
  const scheduleRetryWake = AsyncResource.bind((retryAt: number | undefined) => {
    if (stopped || !isCurrent() || retryAt === undefined || !Number.isFinite(retryAt)) {
      return;
    }
    const targetAt = Math.max(retryAt, Date.now() + 5_000);
    if (retryTimer && retryTimerAt <= targetAt) {
      return;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
    }
    retryTimerAt = targetAt;
    retryTimer = setTimeout(
      () => {
        retryTimer = undefined;
        retryTimerAt = Infinity;
        if (stopped || !isCurrent()) {
          return;
        }
        params.store.invalidateSessionBoards();
        revision = params.store.sessionsRevision;
        params.store.announceChangeEpoch();
      },
      Math.max(0, targetAt - Date.now()),
    );
    retryTimer.unref?.();
  });
  const assertCurrent = () => {
    if (stopped || !isCurrent()) {
      throw new Error("Sessions board service is no longer active.");
    }
  };
  const interactiveAuthority = (caller?: CallerAuthority) => () => {
    assertCurrent();
    caller?.assertCurrent();
  };
  const failCallerFactsAcquisition = (
    error: unknown,
    assertCallerCurrent: () => void,
    message = "Session facts are unavailable. Refresh and retry.",
  ): never => {
    assertCallerCurrent();
    context.logger.warn("Sessions board facts acquisition failed: " + String(error));
    throw new Error(message);
  };
  const split = Boolean(
    getDatabaseEngineInput("workboard")?.reader ||
    getDatabaseEngineInput("state")?.reader ||
    getDatabaseEngineInput("agent")?.reader,
  );
  const unsubscribe = params.gateway.subscribeSessionChanges(({ factsInvalidated }) => {
    if (
      stopped ||
      !hasRead ||
      (factsInvalidated === "category" &&
        !split &&
        ![...projections.values()].some(({ board }) => board.sessions.scope?.group !== undefined))
    ) {
      return;
    }
    if (revision !== params.store.sessionsRevision) {
      boards.clear();
    }
    params.store.invalidateSessionBoards();
    revision = params.store.sessionsRevision;
    if (timer) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped && isCurrent()) {
        params.store.announceChangeEpoch();
      }
    }, 5_000);
    timer.unref?.();
  });
  const project = (
    board: WorkboardSessionsBoard,
    source: SourceSnapshot,
    placements: Map<string, Placements[number]>,
    view?: WorkboardSessionsBoardView,
    preparedFacts?: Map<string, CachedFacts>,
    includeFailureDetails = true,
  ) => {
    for (const key of source.missingSessionKeys ?? []) {
      lastKnown.delete(key);
    }
    const unavailable = new Set<string>();
    const reasons = new Set<string>();
    const resolved = new Map<string, CachedFacts>();
    const hidden = new Set(board.sessions.scope?.hiddenSessionKeys);
    for (const row of source.sessions) {
      if (
        hidden.has(row.key) ||
        row.key === board.sessions.agentSessionKey ||
        (row.isMain && !board.sessions.scope?.includeHome)
      ) {
        continue;
      }
      const previous = preparedFacts?.get(row.key);
      if (
        previous?.source === row &&
        !row.unavailable &&
        isDeepStrictEqual(previous.pin, placements.get(row.key))
      ) {
        resolved.set(row.key, previous);
        continue;
      }
      const { isMain: _isMain, unavailable: failure, pullRequestsStale: _stale, ...facts } = row;
      const current: CachedFacts = {
        source: row,
        facts,
      };
      if (failure) {
        unavailable.add(row.key);
        reasons.add(failure);
        const previousFacts = lastKnown.get(row.key);
        const known = previousFacts?.facts.sessionId === row.sessionId ? previousFacts : undefined;
        current.facts = known ? known.facts : facts;
        current.stale = known?.stale;
      } else {
        current.stale = row.pullRequestsStale;
      }
      resolved.set(row.key, current);
      if (!failure) {
        lastKnown.set(row.key, current);
      }
    }
    const fallback = sessionsBoardFallback(board);
    const sessions: WorkboardSessionsBoardRead["sessions"] = [];
    let rateLimitedCount = 0;
    for (const [key, cached] of resolved) {
      const { facts, source: row } = cached;
      if (!inScope(facts, board, Date.now(), view)) {
        continue;
      }
      if (facts.pullRequestsRateLimited) {
        rateLimitedCount += 1;
      }
      if (cached.row) {
        sessions.push(cached.row);
        continue;
      }
      const known = !row.unavailable || lastKnown.get(key)?.facts.sessionId === row.sessionId;
      const pin = placements.get(row.key);
      const pinned =
        pin?.source === "operator" &&
        board.sessions.columns.some((column) => column.id === pin.columnId);
      const ruleFacts =
        facts.pullRequestsUnavailable || facts.pullRequestsRateLimited
          ? { ...facts, pullRequestsUnavailable: !cached.stale }
          : facts;
      const match = known
        ? board.sessions.columns.find((column) => sessionMatchesColumn(ruleFacts, column))
        : undefined;
      const placed = {
        ...facts,
        columnId: pinned ? pin.columnId : (match ?? fallback).id,
        source: pinned ? ("operator" as const) : ("state" as const),
        reason: pinned
          ? pin.reason
          : !known || (!match && ruleFacts.pullRequestsUnavailable)
            ? "facts-unavailable"
            : match
              ? "Matched column rules"
              : "fallback",
      };
      sessions.push(placed);
      resolved.set(key, { ...cached, pin, row: placed });
    }
    const warnings: string[] = [];
    if (unavailable.size) {
      const warning = `Session facts are unavailable for ${unavailable.size} sessions: ${[...reasons].join("; ")}. Showing the last known placement.`;
      warnings.push(
        includeFailureDetails
          ? warning
          : `Session facts are unavailable for ${unavailable.size} sessions. Showing the last known placement.`,
      );
    }
    if (rateLimitedCount > 0) {
      warnings.push(
        `GitHub is rate limiting pull request updates for ${rateLimitedCount} ${rateLimitedCount === 1 ? "session" : "sessions"}.`,
      );
    }
    return {
      complete: unavailable.size === 0 && !source.missingSessionKeys?.length,
      facts: resolved,
      snapshot: {
        board,
        columns: board.sessions.columns,
        sessions,
        ...(source.people !== undefined ? { people: source.people } : {}),
        ...(warnings.length ? { warning: warnings.join(" ") } : {}),
      },
    };
  };
  const read = async (
    id: string,
    view?: WorkboardSessionsBoardView,
    caller?: CallerAuthority,
  ): Promise<WorkboardSessionsBoardRead> => {
    const assertReadCurrent = interactiveAuthority(caller);
    await ensureReady();
    assertReadCurrent();
    hasRead = true;
    if (revision !== params.store.sessionsRevision) {
      boards.clear();
      revision = params.store.sessionsRevision;
    }
    const admittedRevision = revision;
    let boardRead = split ? params.store.getSessionsBoard(id) : boards.get(id);
    if (!boardRead) {
      boardRead = params.store.getSessionsBoard(id);
      if (boards.size >= 64) {
        boards.delete(boards.keys().next().value!);
      }
      boards.set(id, boardRead);
      void boardRead.catch(() => {
        boards.delete(id);
      });
    }
    const board = await boardRead;
    assertReadCurrent();
    let factsAcquired = false;
    return params.gateway
      .withSessionFacts(sessionSelection(board, view), async (selected) => {
        assertReadCurrent();
        const unavailable = selected.sessions.filter((row) => row.unavailable);
        if (unavailable.length && !factsFailureLogged) {
          const reasons = new Set(unavailable.map((row) => row.unavailable));
          context.logger.warn(
            `Session facts are unavailable for ${unavailable.length} sessions: ${[...reasons].join("; ")}. Showing the last known placement.`,
          );
        }
        factsFailureLogged = unavailable.length > 0;
        const source = caller?.canRead
          ? {
              ...selected,
              sessions: await filterReadableSessionFacts(selected.sessions, caller.canRead, {
                includeUnavailable: true,
              }),
            }
          : selected;
        factsAcquired = true;
        scheduleRetryWake(source.retryAt);
        const key = JSON.stringify([id, view, source.scope ?? source.revision]);
        const admittedAt = Date.now();
        // Tool callers have an additional session policy. Their projections are private.
        const shareProjection = !split && !caller?.canRead;
        const previous = shareProjection ? projections.get(key) : undefined;
        let projection = previous;
        if (
          projection &&
          (projection.revision !== admittedRevision ||
            projection.sourceRevision !== source.revision ||
            projection.expires < admittedAt ||
            projection.retryAt <= admittedAt)
        ) {
          projection = undefined;
        }
        if (!projection) {
          const prepared: PreparedProjection = {
            revision: admittedRevision,
            sourceRevision: source.revision,
            board,
            expires: source.activityExpiresAt ?? Infinity,
            retryAt: source.retryAt ?? Infinity,
            read: Promise.resolve().then(async () => {
              const placements =
                (previous?.board === board ? previous.placements : undefined) ??
                (await params.store.listSessionPlacements(id));
              prepared.placements = placements;
              const {
                snapshot: result,
                complete,
                facts,
              } = project(
                board,
                source,
                new Map(placements.map((pin) => [pin.sessionKey, pin])),
                view,
                isDeepStrictEqual(previous?.board.sessions.columns, board.sessions.columns)
                  ? previous?.facts
                  : undefined,
                !caller?.canRead,
              );
              const maxAge = (board.sessions.scope?.maxAgeHours ?? 72) * 3_600_000;
              prepared.expires = result.sessions.reduce(
                (deadline, row) => Math.min(deadline, row.lastActivityAt + maxAge),
                prepared.expires,
              );
              prepared.facts = complete ? facts : undefined;
              const snapshot = {
                ...result,
                revision: { ...admittedRevision, boardId: id, scope: randomUUID() },
              };
              return { snapshot, complete };
            }),
          };
          if (shareProjection) {
            if (projections.size >= 64) {
              projections.delete(projections.keys().next().value!);
            }
            projections.set(key, prepared);
          }
          projection = prepared;
        }
        try {
          const { snapshot, complete } = await projection.read;
          assertReadCurrent();
          if (
            shareProjection &&
            (!complete || params.store.sessionsRevision !== admittedRevision)
          ) {
            projections.delete(key);
          }
          return snapshot;
        } catch (error) {
          if (shareProjection) {
            projections.delete(key);
          }
          assertReadCurrent();
          throw error;
        }
      })
      .catch((error: unknown) => {
        if (!caller?.canRead || factsAcquired) {
          throw error;
        }
        return failCallerFactsAcquisition(error, assertReadCurrent);
      });
  };
  const cancel = () => {
    stopped = true;
    unsubscribe();
    if (timer) {
      clearTimeout(timer);
    }
    timer = undefined;
    if (retryTimer) {
      clearTimeout(retryTimer);
    }
    retryTimer = undefined;
    retryTimerAt = Infinity;
    lastKnown.clear();
    projections.clear();
    boards.clear();
  };
  return {
    read,
    cancel,
    async stop() {
      cancel();
      await readiness?.catch(() => {});
    },
    async update(id, patch, caller) {
      const assertWriteCurrent = interactiveAuthority(caller);
      await ensureReady();
      assertWriteCurrent();
      let referenceEdits: SessionReferenceEdits | undefined;
      if (
        isRecord(patch) &&
        ((caller?.canRead !== undefined && "agentSessionKey" in patch) ||
          "scope" in patch ||
          (isRecord(patch.scopeChanges) &&
            ("includeSessionKeys" in patch.scopeChanges || "hideSessionKey" in patch.scopeChanges)))
      ) {
        const saved = (await readForWorkboardMutation(() => params.store.getSessionsBoard(id)))
          .sessions;
        const next = patchWorkboardSessionsBoardSpec(saved, patch);
        const added = new Set<string>();
        const removed: SessionReferenceEdits["removable"] = {};
        for (const field of SESSION_REFERENCE_FIELDS) {
          const before = new Set(saved.scope?.[field]);
          const after = new Set(next.scope?.[field]);
          for (const key of after) {
            if (!before.has(key)) {
              added.add(key);
            }
          }
          removed[field] = [...before].filter((key) => !after.has(key));
        }
        const additions = [...added];
        const submitted = caller?.canRead
          ? sessionReferenceKeys(
              {
                sessions: patchWorkboardSessionsBoardSpec(
                  { columns: saved.columns, scope: {} },
                  patch,
                ),
              },
              true,
            )
          : [];
        await readForWorkboardMutation(() =>
          requireReadableSessionReferences(
            params.gateway,
            [...new Set([...additions, ...submitted])],
            caller?.canRead,
          ),
        );

        const keys = [...new Set(Object.values(removed).flat())];
        const verified = new Set<string>();
        try {
          for (let offset = 0; offset < keys.length; offset += 40) {
            const requested = keys.slice(offset, offset + 40);
            const { sessions, confirmedAbsentSessionKeys } = await readForWorkboardMutation(() =>
              params.gateway.readSessionFacts({
                sessionKeys: requested,
                confirmAbsence: true,
              }),
            );
            const readable = await readForWorkboardMutation(() =>
              filterReadableSessionFacts(sessions, caller?.canRead),
            );
            for (const { key } of readable) {
              verified.add(key);
            }
            for (const key of confirmedAbsentSessionKeys ?? []) {
              verified.add(key);
            }
          }
        } catch (error) {
          return failCallerFactsAcquisition(
            error,
            assertWriteCurrent,
            "Could not verify the saved session references. Refresh and retry.",
          );
        }
        const removable: SessionReferenceEdits["removable"] = {};
        for (const field of SESSION_REFERENCE_FIELDS) {
          removable[field] = removed[field]?.filter((key) => verified.has(key));
        }
        referenceEdits = { added: additions, removable };
      }
      return await params.store.updateSessionsBoard(id, patch, assertWriteCurrent, referenceEdits);
    },
    async move(id, sessionKey, columnId, caller) {
      const assertWriteCurrent = interactiveAuthority(caller);
      assertWriteCurrent();
      const snapshot = await readForWorkboardMutation(() => read(id, undefined, caller));
      const board = snapshot.board;
      if (!board.sessions.columns.some((column) => column.id === columnId)) {
        throw new Error("Unknown Sessions board column.");
      }
      const visible = snapshot.sessions.find((row) => row.key === sessionKey);
      if (!visible) {
        throw new Error("Session is not available in this board's scope.");
      }
      const result = await readForWorkboardMutation(() =>
        params.gateway.readSessionFacts({ sessionKeys: [sessionKey] }).then(async (selected) => ({
          ...selected,
          sessions: await filterReadableSessionFacts(selected.sessions, caller?.canRead, {
            includeUnavailable: true,
          }),
        })),
      ).catch((error: unknown) => {
        if (!caller?.canRead) {
          throw error;
        }
        return failCallerFactsAcquisition(error, assertWriteCurrent);
      });
      const facts = result.sessions.find(
        (entry) =>
          entry.key === sessionKey &&
          entry.sessionId === visible.sessionId &&
          inScope(entry, board, Date.now()),
      );
      if (!facts) {
        throw new Error("Session is not available in this board's scope.");
      }
      const previous = (
        await readForWorkboardMutation(() => params.store.listSessionPlacements(id))
      ).find((entry) => entry.sessionKey === sessionKey);
      if (
        !(await params.store.writeSessionPlacement(
          id,
          {
            sessionKey,
            columnId,
            source: "operator",
            reason: "Moved by operator",
            factsHash: "",
            updatedAt: Date.now(),
            expectedUpdatedAt: previous?.updatedAt,
          },
          { expectedSpec: board.sessions, assertCurrent: assertWriteCurrent },
        ))
      ) {
        throw new Error("Sessions board changed. Refresh and retry the move.");
      }
      const moved = await readForWorkboardMutation(() => read(id, undefined, caller));
      const row = moved.sessions.find(
        (entry) => entry.key === sessionKey && entry.sessionId === facts.sessionId,
      );
      if (!row) {
        return moved;
      }
      const { key, sessionId, columnId: placedColumnId, source, reason } = row;
      return { ...moved, placement: { key, sessionId, columnId: placedColumnId, source, reason } };
    },
  };
}

type ParametersOfStart = Parameters<OpenClawPluginService["start"]>[0];

export function createWorkboardSessionsBoardService(
  params: SessionsBoardServiceParams,
): WorkboardSessionsBoardService {
  let owned: Owner | undefined;
  const current = () => {
    const owner = activeState().owner;
    if (!owner) {
      throw new Error("Sessions board service is unavailable.");
    }
    return owner;
  };
  const present = async <Result extends WorkboardSessionsBoardRead>(
    result: Result,
    caller?: CallerAuthority,
  ) => {
    const board = await presentWorkboardBoard(params.gateway, result.board, caller?.canRead);
    caller?.assertCurrent();
    const revision = result.revision;
    if (board === result.board) {
      return result;
    }
    if (!revision) {
      return { ...result, board };
    }
    const scope = createHash("sha256")
      .update(JSON.stringify([revision.scope, board.sessions]))
      .digest("base64url");
    return { ...result, board, revision: { ...revision, scope } };
  };
  return {
    id: "workboard-sessions-board",
    async start(context) {
      const state = activeState();
      await state.owner?.stop();
      state.owner = undefined;
      const owner = createOwner(params, context, () => activeState().owner === owner);
      owned = state.owner = owner;
    },
    async stop() {
      if (!owned) {
        return;
      }
      const owner = owned;
      owned = undefined;
      if (activeState().owner === owner) {
        activeState().owner = undefined;
      }
      await owner.stop();
    },
    read: async (id, view, caller) => present(await current().read(id, view, caller), caller),
    async update(id, patch, caller) {
      const updated = await current().update(id, patch, caller);
      const board = await readForWorkboardMutation(() =>
        presentWorkboardBoard(params.gateway, updated, caller?.canRead),
      );
      caller?.assertCurrent();
      return board;
    },
    async move(id, key, column, caller) {
      const moved = await current().move(id, key, column, caller);
      return readForWorkboardMutation(() => present(moved, caller));
    },
  };
}

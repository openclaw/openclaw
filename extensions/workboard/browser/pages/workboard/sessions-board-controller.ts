import type { UsersSelfResult } from "@openclaw/gateway-protocol";
import type {
  WorkboardBoardSummary,
  WorkboardSessionsBoard,
  WorkboardSessionsBoardMoveResult,
  WorkboardSessionsBoardRead,
  WorkboardSessionsBoardRevision,
  WorkboardSessionsBoardView,
} from "@openclaw/workboard-contract";
import type { ControlUiHost, ControlUiSession } from "openclaw/plugin-sdk/control-ui";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { normalizeWorkboardChange } from "../../lib/workboard/change-payload.ts";

/** Optional host contract supplied by the shared page dock owner. */
type BoardDockHost = ControlUiHost & {
  dock?: {
    openSession: (params: {
      sessionKey: string;
      agentId: string;
      label: string;
      context?: { page: string; detail?: Readonly<Record<string, string>> };
    }) => void;
    close: () => void;
    readonly openSessionKey: string | null;
  };
};

export function createSessionsBoardController(host: BoardDockHost, notify: () => void) {
  let boardId: string | undefined;
  let active = false;
  let generation = 0;
  let attempted = false;
  let pending: Promise<boolean> | undefined;
  let snapshot: WorkboardSessionsBoardRead | undefined;
  // Board metadata survives people-filter changes; session emptiness needs its own accepted read.
  let sessionsLoaded = false;
  let revision: WorkboardSessionsBoardRevision | undefined;
  let error: string | undefined;
  type Move = Pick<
    WorkboardSessionsBoardRead["sessions"][number],
    "key" | "sessionId" | "columnId"
  >;
  let writing: { move?: Move; rowRevision?: WorkboardSessionsBoardRevision } | undefined;
  let draggedKey: string | undefined;
  let dropColumn: string | undefined;
  let peopleFilter = "everyone";
  let agentFilter: string | undefined;
  let viewerProfileId: string | undefined;
  let gatewayId: string | undefined;
  let identityLoad: Promise<{ gatewayId?: string; viewerProfileId?: string }> | undefined;
  let restoredBoardId: string | undefined;
  const invalidate = () => {
    generation += 1;
    writing = undefined;
    pending = undefined;
    revision = undefined;
  };
  const storageKey = (id: string) =>
    gatewayId && viewerProfileId
      ? `openclaw.workboard.sessions.people:${JSON.stringify([gatewayId, viewerProfileId, id])}`
      : undefined;
  // The preference scope follows the live connection: a reconnect within one mount may
  // belong to another viewer or Gateway, so identity reloads whenever the view activates.
  const resetIdentity = () => {
    identityLoad = undefined;
    gatewayId = undefined;
    viewerProfileId = undefined;
    restoredBoardId = undefined;
  };
  const loadIdentity = () =>
    (identityLoad ??= Promise.allSettled([
      host.request<{ deviceId: string }>("gateway.identity.get", {}),
      host.request<UsersSelfResult>("users.self", {}),
    ]).then(([gateway, viewer]) => ({
      gatewayId: gateway.status === "fulfilled" ? gateway.value.deviceId : undefined,
      viewerProfileId: viewer.status === "fulfilled" ? viewer.value.profile.id : undefined,
    })));
  const restoreFilter = (id: string) => {
    if (restoredBoardId === id) {
      return;
    }
    restoredBoardId = id;
    peopleFilter = "everyone";
    try {
      const key = storageKey(id);
      const saved = key ? localStorage.getItem(key) : null;
      if (saved === "me" || (saved?.startsWith("profile:") && saved.length > 8)) {
        peopleFilter = saved;
      }
    } catch {
      // Browser storage is optional; the current view remains usable without it.
    }
  };
  // Retain the created conversation if saving its reference fails, so Retry never creates a duplicate.
  let createdConversation: { boardId: string; sessionKey: string; agentId: string } | undefined;
  const current = (id: string, receipt: number) =>
    active &&
    host.connection.connected &&
    boardId === id &&
    receipt === generation &&
    !host.signal.aborted;
  const writable = () =>
    active && host.connection.connected && host.connection.canWrite && !host.signal.aborted;

  const read = async (more = false): Promise<boolean> => {
    if (!active || !boardId) {
      return false;
    }
    if (pending) {
      return pending;
    }
    if (more && !snapshot?.nextCursor) {
      return false;
    }
    const id = boardId;
    const receipt = generation;
    const previous = snapshot;
    attempted = true;
    const load = (async () => {
      try {
        const identity = await loadIdentity();
        if (!current(id, receipt)) {
          return false;
        }
        gatewayId = identity.gatewayId;
        viewerProfileId = identity.viewerProfileId;
        restoreFilter(id);
        const view: WorkboardSessionsBoardView = {
          includePeople: true,
          ...(agentFilter ? { agentId: agentFilter } : {}),
          ...(peopleFilter === "me" ? { involvingMe: true } : {}),
          ...(peopleFilter.startsWith("profile:")
            ? { involvingProfileId: peopleFilter.slice(8) }
            : {}),
        };
        const result = await host.request<
          | (WorkboardSessionsBoardRead & { revision: WorkboardSessionsBoardRevision })
          | { unchanged: true; revision: WorkboardSessionsBoardRevision }
        >("workboard.sessionsBoard.read", {
          boardId: id,
          view,
          ...(more ? { after: previous?.nextCursor } : revision ? { sinceRevision: revision } : {}),
        });
        if (!current(id, receipt)) {
          return false;
        }
        if (!("unchanged" in result)) {
          let page = result;
          const sessions = new Map(
            (more ? (previous?.sessions ?? []) : []).map((session) => [session.key, session]),
          );
          const move = writing?.move;
          let rowRevision = more ? writing?.rowRevision : undefined;
          for (;;) {
            for (const session of page.sessions) {
              sessions.set(session.key, session);
              if (move && session.key === move.key && session.sessionId === move.sessionId) {
                rowRevision = page.revision;
              }
            }
            // A refresh restores the loaded window, while Load more requests just one page.
            if (more || !page.nextCursor || sessions.size >= (previous?.sessions.length ?? 0)) {
              break;
            }
            page = await host.request<
              WorkboardSessionsBoardRead & { revision: WorkboardSessionsBoardRevision }
            >("workboard.sessionsBoard.read", { boardId: id, view, after: page.nextCursor });
            if (!current(id, receipt)) {
              return false;
            }
          }
          snapshot = { ...result, sessions: [...sessions.values()], nextCursor: page.nextCursor };
          if (writing?.move) {
            // Cursors read fresh projections. Publish the target row's clock only with its window.
            writing.rowRevision = rowRevision;
          }
        }
        if (!more) {
          revision = result.revision;
        }
        sessionsLoaded = true;
        error = undefined;
        return true;
      } catch (cause) {
        if (current(id, receipt)) {
          error = formatUiError(cause);
        }
        return false;
      }
    })();
    pending = load;
    notify();
    try {
      return await load;
    } finally {
      if (pending === load) {
        pending = undefined;
      }
      notify();
    }
  };

  const write = async (operation: (id: string, receipt: number) => Promise<void>, move?: Move) => {
    if (!boardId || !writable() || writing) {
      return;
    }
    const id = boardId;
    invalidate();
    const receipt = generation;
    writing = { move };
    error = undefined;
    notify();
    try {
      await operation(id, receipt);
      if (pending) {
        await pending;
      }
      if (current(id, receipt)) {
        await read();
      }
    } catch (cause) {
      if (current(id, receipt)) {
        error = formatUiError(cause);
      }
    } finally {
      if (current(id, receipt)) {
        writing = undefined;
      }
      notify();
    }
  };

  const agentOfSession = (sessionKey: string) =>
    host.sessions.rows.find((session) => session.key === sessionKey)?.agentId ??
    snapshot?.sessions.find((session) => session.key === sessionKey)?.agentId ??
    host.agents.rows.find((agent) => sessionKey.startsWith(`agent:${agent.id}:`))?.id;

  // Resolve, create, or repair the saved Board agent conversation without opening it.
  const ensureAgent = async (
    id: string,
    receipt: number,
  ): Promise<{ sessionKey: string; agentId: string; label: string } | undefined> => {
    if (!host.dock || !snapshot?.board.sessions) {
      return undefined;
    }
    const board = snapshot.board;
    const spec = board.sessions;
    const label = t("workboard.sessionsBoard.agentLabel", { name: board.name || id });
    let sessionKey = spec.agentSessionKey;
    let agentId = sessionKey
      ? agentOfSession(sessionKey)
      : (spec.scope?.agentIds?.[0] ??
        host.agents.scopeId ??
        host.agents.selectedId ??
        host.agents.defaultId ??
        host.connection.assistantAgentId ??
        undefined);
    if (sessionKey) {
      const { session } = await host.request<{ session: ControlUiSession | null }>(
        "sessions.describe",
        { key: sessionKey },
      );
      if (!current(id, receipt) || !writable()) {
        return undefined;
      }
      agentId = session?.agentId ?? agentId;
      if (!session?.isDock) {
        sessionKey = undefined;
      }
    }
    if (!sessionKey) {
      if (createdConversation?.boardId === id) {
        ({ sessionKey, agentId } = createdConversation);
      } else {
        if (!agentId) {
          throw new Error(t("workboard.sessionsBoard.agentUnavailable"));
        }
        sessionKey =
          (await host.sessions.create({
            agentId,
            displayName: label,
            surface: "plugin-dock",
          })) ?? undefined;
        if (!sessionKey) {
          throw new Error(t("workboard.sessionsBoard.agentCreateFailed"));
        }
        createdConversation = { boardId: id, sessionKey, agentId };
      }
      if (!current(id, receipt) || !writable()) {
        return undefined;
      }
      await host.request("workboard.sessionsBoard.update", {
        boardId: id,
        patch: { agentSessionKey: sessionKey },
      });
      if (current(id, receipt) && snapshot) {
        snapshot = {
          ...snapshot,
          board: { ...board, sessions: { ...spec, agentSessionKey: sessionKey } },
        };
        createdConversation = undefined;
      }
    }
    if (!current(id, receipt) || !writable()) {
      return undefined;
    }
    if (!agentId) {
      throw new Error(t("workboard.sessionsBoard.agentUnavailable"));
    }
    return { sessionKey, agentId, label };
  };

  return {
    hasCurrent(payload: unknown) {
      const change = normalizeWorkboardChange(payload);
      return Boolean(
        active &&
        boardId &&
        change &&
        revision &&
        change.epoch === revision.epoch &&
        change.sessionsRevision === revision.revision,
      );
    },
    get snapshot() {
      return snapshot;
    },
    get sessionsLoaded() {
      return sessionsLoaded;
    },
    get peopleFilter() {
      return peopleFilter;
    },
    get viewerProfileId() {
      return viewerProfileId;
    },
    selectPeople(value: string) {
      if (!boardId || !active || writing || value === peopleFilter) {
        return;
      }
      peopleFilter = value;
      try {
        const key = storageKey(boardId);
        if (key) {
          localStorage.setItem(key, value);
        }
      } catch {
        // Keep the selection for this mounted view if storage is unavailable.
      }
      invalidate();
      snapshot = snapshot ? { ...snapshot, sessions: [], nextCursor: undefined } : undefined;
      sessionsLoaded = false;
      error = undefined;
      void read();
    },
    get error() {
      return error;
    },
    get loading() {
      return Boolean(pending);
    },
    get busy() {
      return Boolean(writing);
    },
    get pendingMove() {
      return writing?.move;
    },
    get draggedKey() {
      return draggedKey;
    },
    get dropColumn() {
      return dropColumn;
    },
    get hasDock() {
      return Boolean(host.dock);
    },
    sync(board: WorkboardBoardSummary | undefined | null, enabled: boolean) {
      const nextId = board?.kind === "sessions" ? board.id : undefined;
      const nextAgent = host.agents.scopeId || undefined;
      const agentChanged = agentFilter !== nextAgent;
      const clearSessions = () => {
        snapshot = snapshot ? { ...snapshot, sessions: [], nextCursor: undefined } : undefined;
        sessionsLoaded = false;
        error = undefined;
      };
      if (boardId !== nextId || active !== enabled) {
        invalidate();
        attempted = false;
        draggedKey = undefined;
        dropColumn = undefined;
        if (boardId !== nextId) {
          restoredBoardId = undefined;
          peopleFilter = "everyone";
          snapshot = undefined;
          sessionsLoaded = false;
          error = undefined;
        } else if (agentChanged) {
          clearSessions();
        }
        if (enabled && !active) {
          resetIdentity();
          peopleFilter = "everyone";
        }
        boardId = nextId;
        active = enabled;
        agentFilter = nextAgent;
      } else if (agentChanged) {
        agentFilter = nextAgent;
        invalidate();
        attempted = false;
        clearSessions();
      }
      if (active && boardId && !attempted) {
        void read();
      }
    },
    read: () => read(),
    loadMore: () => read(true),
    move: (sessionKey: string, columnId: string) => {
      const row = snapshot?.sessions.find((session) => session.key === sessionKey);
      if (!row) {
        return undefined;
      }
      return write(
        async (id, receipt) => {
          const { placement, revision: moveRevision } =
            await host.request<WorkboardSessionsBoardMoveResult>("workboard.sessionsBoard.move", {
              boardId: id,
              sessionKey,
              columnId,
            });
          // Settle an overlapping scoped read before deciding whether the move adds newer facts.
          if (current(id, receipt) && pending) {
            await pending;
          }
          const readRevision = writing?.rowRevision ?? revision;
          if (
            !current(id, receipt) ||
            !snapshot ||
            placement?.key !== row.key ||
            placement.sessionId !== row.sessionId ||
            !snapshot.columns.some((column) => column.id === placement.columnId) ||
            (readRevision &&
              (!moveRevision ||
                moveRevision.epoch !== readRevision.epoch ||
                moveRevision.boardId !== readRevision.boardId ||
                moveRevision.revision <= readRevision.revision))
          ) {
            return;
          }
          // Move and read share the board clock, not the scoped read's conditional token.
          // Only update placement; the scoped read owns membership and facts.
          snapshot = {
            ...snapshot,
            sessions: snapshot.sessions.map((entry) =>
              entry.key === placement.key && entry.sessionId === placement.sessionId
                ? { ...entry, ...placement }
                : entry,
            ),
          };
        },
        { key: row.key, sessionId: row.sessionId, columnId },
      );
    },
    hide: (sessionKey: string) =>
      write(async (id, receipt) => {
        const previous = snapshot;
        if (!previous) {
          return;
        }
        const scope = previous.board.sessions.scope ?? {};
        const nextScope = {
          ...scope,
          hiddenSessionKeys: [...new Set([...(scope.hiddenSessionKeys ?? []), sessionKey])],
        };
        // Hiding takes effect at once; the read that follows the write reconciles the board.
        snapshot = {
          ...previous,
          board: { ...previous.board, sessions: { ...previous.board.sessions, scope: nextScope } },
          sessions: previous.sessions.filter((row) => row.key !== sessionKey),
        };
        notify();
        try {
          const { board } = await host.request<{ board: WorkboardSessionsBoard }>(
            "workboard.sessionsBoard.update",
            { boardId: id, patch: { scopeChanges: { hideSessionKey: sessionKey } } },
          );
          if (current(id, receipt) && snapshot) {
            snapshot = { ...snapshot, board };
          }
        } catch (cause) {
          if (current(id, receipt) && snapshot !== previous) {
            snapshot = previous;
          }
          throw cause;
        }
      }),
    drag(sessionKey?: string, columnId?: string) {
      draggedKey = sessionKey;
      dropColumn = columnId;
      notify();
    },
    openAgent: () =>
      write(async (id, receipt) => {
        const conversation = await ensureAgent(id, receipt);
        if (conversation && host.dock) {
          host.dock.openSession({
            ...conversation,
            context: { page: "workboard", detail: { boardId: id } },
          });
        }
      }),
    /**
     * Resolve the Board agent conversation for a voice turn that started on
     * `startedOn`. Every refusal or failure throws to the microphone: the speaker
     * watches it, and a turn must never reach another board's agent.
     */
    async voiceConversation(startedOn: string) {
      if (!active || boardId !== startedOn) {
        throw new Error(t("workboard.voice.boardChanged"));
      }
      if (writing) {
        throw new Error(t("workboard.voice.busy"));
      }
      let conversation: Awaited<ReturnType<typeof ensureAgent>>;
      let failure: unknown;
      await write(async (id, receipt) => {
        try {
          conversation = await ensureAgent(id, receipt);
        } catch (cause) {
          failure = cause;
        }
      });
      if (failure) {
        throw failure;
      }
      if (!conversation) {
        throw new Error(
          t(
            active && boardId === startedOn
              ? "workboard.voice.boardNotReady"
              : "workboard.voice.boardChanged",
          ),
        );
      }
      return conversation;
    },
    /**
     * The saved Board agent conversation of `startedOn`, read without creating
     * or repairing it. A saved reference that is no longer a dock conversation
     * is replaced on send; settings changed before then stay with the old one.
     */
    voiceConversationTarget(startedOn: string) {
      const sessionKey =
        active && boardId === startedOn ? snapshot?.board.sessions?.agentSessionKey : undefined;
      return sessionKey ? { sessionKey, agentId: agentOfSession(sessionKey) } : undefined;
    },
    dispose() {
      active = false;
      invalidate();
    },
  };
}

export type SessionsBoardController = ReturnType<typeof createSessionsBoardController>;

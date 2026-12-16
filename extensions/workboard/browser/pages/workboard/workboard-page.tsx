/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createSignal, Match, Show, Switch } from "solid-js";
import { AgentPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { VoiceBoardControl } from "../../components/voice-board-control.tsx";
import { WorkboardBoardGlyph } from "../../components/workboard-board-glyph.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { listen } from "../../lib/listener.ts";
import { workboardCardBoardId } from "../../lib/workboard/board-filter.ts";
import { workboardBoardName } from "../../lib/workboard/board-presentation.ts";
import type { WorkboardCapability } from "../../lib/workboard/capability.ts";
import { workboardCardSessionKey } from "../../lib/workboard/card-state.ts";
import { classificationSlotsFromBoards } from "../../lib/workboard/classification.ts";
import { WORKBOARD_CHANGED_EVENT } from "../../lib/workboard/index.ts";
import { indexWorkboardSessions } from "../../lib/workboard/lifecycle.ts";
import {
  configureWorkboardLiveRefresh,
  handleWorkboardChanged,
  resumeWorkboardLiveRefresh,
} from "../../lib/workboard/live-refresh.ts";
import {
  loadWorkboard,
  refreshWorkboard,
  shouldDeferWorkboardLiveRefresh,
} from "../../lib/workboard/loading.ts";
import {
  getWorkboardRuntime,
  invalidateWorkboardLoads,
  resetWorkboardConnectionState,
  stopWorkboardLiveRefresh,
} from "../../lib/workboard/runtime.ts";
import {
  createWorkboardSessionResolver,
  createWorkboardDockSessions,
} from "../../lib/workboard/session-resolution.ts";
import type { WorkboardBoardMetadata } from "../../lib/workboard/types.ts";
import {
  buildAgentFilterOptions,
  normalizeActiveAgentFilter,
  matchesAgentScope,
  workboardAgentsList,
} from "./agent-filter.ts";
import { matchesBoardFilter, WORKBOARD_ALL_BOARDS_FILTER } from "./board-filter.ts";
import { openLinkedCardDetails, reconcileCardOverlays } from "./card-navigation.ts";
import { workboardPageTarget } from "./page-target.ts";
import { createSessionsBoardController } from "./sessions-board-controller.ts";
import {
  BoardAutomationHeading,
  syncBoardAutomationReads,
  type AutomationRead,
} from "./view-automation.tsx";
import {
  createBoardDraft,
  createNewBoardDraft,
  BoardModal,
  type BoardDraft,
} from "./view-board-modal.tsx";
import { getVisibleDetailCard } from "./view-card-details.tsx";
import {
  dispatchSummaryMessage,
  workboardScopeSessionChoices,
  type WorkboardProps,
} from "./view-helpers.tsx";
import { reconcileSelectionScope } from "./view-selection.tsx";
import { SessionsBoard } from "./view-sessions-board.tsx";
import { SessionsScopeHeading } from "./view-sessions-scope.tsx";
import { WorkboardUnavailableTarget } from "./view-unavailable-target.tsx";
import { WorkboardView } from "./view.tsx";

export function createWorkboardPage(
  workboard: WorkboardCapability,
  registerBoardNavigation: (board: WorkboardBoardMetadata) => void,
): ControlUiView {
  return (container, initialContext) => {
    const host = initialContext.host;
    let context = initialContext;
    let disposed = false;
    let boardDraft: BoardDraft | null = null;
    let focusTarget: HTMLElement | undefined;
    let heading: HTMLElement | undefined;
    const automations = new Map<string, AutomationRead>();
    type PagePresentation = {
      workboardProps: WorkboardProps & { onRefresh: () => void };
      selectedBoard: (typeof state.boards)[number] | null | undefined;
      boardAutomation?: AutomationRead["state"];
      unavailableTarget: "board" | "card" | undefined;
      pageError?: string;
      boards: typeof state.boards;
      boardDraft: BoardDraft | null;
      revision: number;
    };
    const [presentation, setPresentation] = createSignal<PagePresentation>();
    let revision = 0;
    let queued = false;
    let connected = false;
    let refreshActive = false;
    let metadataGeneration = 0;
    let navigationGeneration = 0;
    let metadataLoad: Promise<void> | null = null;
    // Card reloads cannot clear an unresolved agent/session metadata failure.
    let metadataError: string | null = null;
    let observedScope: string | null | undefined;
    let lastLinkedCard: string | undefined;
    let pendingLinkedCard: string | undefined;
    let linkedCardUnavailable = false;
    const routeBoardId = () =>
      context.props.boardId || context.props.boardFilter || WORKBOARD_ALL_BOARDS_FILTER;
    const navigateBoard = (boardId?: string, cardId = context.props.cardId ? "" : undefined) =>
      host.navigation.openPage(workboardPageTarget(boardId, cardId), {
        replace: true,
        preserveSearch: true,
      });
    const state = workboard.state;
    const runtime = getWorkboardRuntime(workboard);
    // Announce at the page lifetime, not at each modal that renders the same outcome.
    type ControlUiToast = Parameters<typeof host.ui.showToast>[0];
    const notice = (
      placement: ControlUiToast["placement"],
      severity: ControlUiToast["severity"],
    ) => {
      let previous: unknown;
      let active: AbortController | undefined;
      return (message?: string, key: unknown = message) => {
        if (Object.is(key, previous)) {
          return;
        }
        previous = key;
        active?.abort();
        active = undefined;
        if (message && context.presented && !disposed && !context.signal.aborted) {
          active = new AbortController();
          host.ui.showToast({ message, severity, placement, signal: active.signal });
        }
      };
    };
    const actionError = notice("action", "error");
    const arrivalsError = notice("background", "error");
    const actionResult = notice("action", "info");
    const boardSaveError = notice("action", "error");
    let roster: typeof host.sessions.rows | undefined;
    let sessions = indexWorkboardSessions([]);
    const publishPresentation = () => {
      if (disposed || queued) {
        return;
      }
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!disposed) {
          update();
        }
      });
    };
    const sessionResolver = createWorkboardSessionResolver(host, publishPresentation);
    // Separate, dock-inclusive route for the interaction fallback; never merged into the
    // board roster, which feeds the attention filter.
    const dockSessions = createWorkboardDockSessions(host, publishPresentation);
    const sessionsBoard = createSessionsBoardController(host, publishPresentation);
    const completeLinkedCardLoad = async (read: Promise<boolean>) => {
      const navigation = navigationGeneration;
      const linkedCard = pendingLinkedCard;
      const loaded = await read;
      if (
        !loaded ||
        !linkedCard ||
        linkedCard !== pendingLinkedCard ||
        disposed ||
        navigation !== navigationGeneration
      ) {
        return loaded;
      }
      // Keep failed reads pending; settle successful reads once so closing details stays final.
      pendingLinkedCard = undefined;
      linkedCardUnavailable = !openLinkedCardDetails(
        state,
        linkedCard,
        host.agents.defaultId ?? host.connection.assistantAgentId,
        host.agents.scopeId,
      );
      publishPresentation();
      return loaded;
    };
    const refreshCards = (source: "manual" | "live") =>
      completeLinkedCardLoad(
        refreshWorkboard({
          host: workboard,
          client: connected ? host : null,
          source,
          includeCardId: pendingLinkedCard,
          refreshDiagnostics: source === "manual" && host.connection.canWrite,
        }),
      );
    const stop = () => {
      // A paused page no longer owns shared loads started by session actions.
      if (!refreshActive) {
        return;
      }
      refreshActive = false;
      stopWorkboardLiveRefresh(workboard);
      resetWorkboardConnectionState(workboard);
    };
    const refreshMetadata = () => {
      if (disposed || !connected) {
        return Promise.resolve();
      }
      if (metadataLoad) {
        return metadataLoad;
      }
      const generation = metadataGeneration;
      const load = host.agents
        .refresh()
        .then(() => {
          if (disposed || generation !== metadataGeneration) {
            return;
          }
          metadataError = null;
          publishPresentation();
        })
        .catch((error: unknown) => {
          if (disposed || generation !== metadataGeneration) {
            return;
          }
          metadataError = formatUiError(error);
          publishPresentation();
        })
        .finally(() => {
          if (metadataLoad === load) {
            metadataLoad = null;
          }
        });
      metadataLoad = load;
      return load;
    };
    const synchronizeConnection = () => {
      const nextConnected = host.connection.connected;
      if (connected === nextConnected) {
        return;
      }
      connected = nextConnected;
      metadataGeneration += 1;
      metadataLoad = null;
      if (connected) {
        void refreshMetadata();
      } else {
        sessionsBoard.sync(
          state.boards.find((board) => board.id === state.boardFilter),
          false,
        );
        stop();
      }
    };
    const update = () => {
      synchronizeConnection();
      const defaultAgentId = host.agents.defaultId ?? host.connection.assistantAgentId;
      const agentsList = workboardAgentsList(host.agents);
      const boardId = routeBoardId();
      const scope = host.agents.scopeId;
      if (observedScope !== scope) {
        if (observedScope !== undefined) {
          pendingLinkedCard = undefined;
        }
        observedScope = scope;
        state.agentFilter = "all";
        reconcileCardOverlays(state, (card) => matchesAgentScope(card, defaultAgentId, scope));
      }
      if (state.boardFilter !== boardId) {
        if (state.boards.find((board) => board.id === state.boardFilter)?.kind === "sessions") {
          state.loaded = false;
          state.loadAttempted = false;
        }
        state.boardFilter = boardId;
        reconcileCardOverlays(state, (card) => matchesBoardFilter(card, boardId));
      }
      const selectedBoard =
        boardId === WORKBOARD_ALL_BOARDS_FILTER
          ? null
          : state.boards.find((board) => board.id === boardId);
      sessionsBoard.sync(selectedBoard, connected && context.presented);
      if (connected && context.presented) {
        refreshActive = true;
        const linkedCard = context.props.cardId || undefined;
        const newLinkedCard =
          linkedCard !== lastLinkedCard && linkedCard !== state.detailCardId
            ? linkedCard
            : undefined;
        if (lastLinkedCard !== linkedCard) {
          if (lastLinkedCard === state.detailCardId) {
            state.detailCardId = null;
          }
          pendingLinkedCard = newLinkedCard;
          lastLinkedCard = linkedCard;
          linkedCardUnavailable = false;
        }
        const force = configureWorkboardLiveRefresh({
          host: workboard,
          client: host,
          shouldDefer: () =>
            Boolean(
              boardDraft ||
              sessionsBoard.busy ||
              sessionsBoard.draggedKey ||
              (selectedBoard?.kind !== "sessions" && shouldDeferWorkboardLiveRefresh(state)),
            ),
          refresh:
            selectedBoard?.kind === "sessions"
              ? sessionsBoard.read
              : pendingLinkedCard
                ? () => refreshCards("live")
                : undefined,
        });
        void completeLinkedCardLoad(
          loadWorkboard({
            host: workboard,
            client: host,
            force: force || Boolean(newLinkedCard),
            includeCardId: pendingLinkedCard,
            refreshDiagnostics: host.connection.canWrite && selectedBoard?.kind !== "sessions",
          }),
        );
        resumeWorkboardLiveRefresh(workboard);
      } else {
        stop();
      }
      const detailCard = getVisibleDetailCard(state);
      const detailJobId = detailCard
        ? state.boards.find((board) => board.id === workboardCardBoardId(detailCard))
            ?.automationJobId
        : undefined;
      const activeJobIds = new Set(
        connected && context.presented
          ? [selectedBoard?.automationJobId, detailJobId].filter((id) => typeof id === "string")
          : [],
      );
      syncBoardAutomationReads({
        client: host,
        reads: automations,
        activeJobIds,
        isDisposed: () => disposed,
        publish: publishPresentation,
      });
      const focusedCard = state.draftOpen
        ? state.cards.find((card) => card.id === state.editingCardId)
        : getVisibleDetailCard(state);
      sessionResolver.sync(
        focusedCard ? workboardCardSessionKey(focusedCard) : undefined,
        connected && context.presented,
      );
      // Opened only while a loaded card actually carries an interaction link and owns no
      // execution session, so a board that never used dictation reads nothing extra. One
      // dock-inclusive read per board view serves every such card, never one per card.
      dockSessions.sync(
        connected &&
          context.presented &&
          state.cards.some(
            (card) => Boolean(card.metadata?.interaction) && !workboardCardSessionKey(card),
          ),
      );
      const sessionResolution = sessionResolver.resolution;
      const sessionError =
        sessionResolution && sessionResolution.status !== "resolved"
          ? sessionResolution.error
          : undefined;
      const pageError = [metadataError, sessionError].filter(Boolean).join("\n") || undefined;
      const cardsKnown = state.loaded || state.cards.length > 0;
      const showsCards = selectedBoard?.kind !== "sessions";
      const readError = runtime.loadError ?? state.lastRefreshError ?? undefined;
      const initialError = showsCards && !cardsKnown ? readError : undefined;
      if (context.presented && showsCards) {
        const manual = runtime.loadSource === "manual";
        const mutationError = state.error !== runtime.loadError ? state.error : null;
        const actionFailure = mutationError ?? (manual && cardsKnown ? readError : undefined);
        actionError(actionFailure ?? undefined);
        arrivalsError(
          [
            ...new Set([pageError, !manual && cardsKnown ? readError : undefined].filter(Boolean)),
          ].join("\n") || undefined,
        );
        const result = state.bulkResult ?? state.lastDispatchSummary;
        actionResult(
          !actionFailure && result
            ? state.bulkResult
              ? t("workboard.bulkResult", {
                  completed: String(state.bulkResult.completed),
                  total: String(state.bulkResult.total),
                })
              : dispatchSummaryMessage(state)
            : undefined,
          result ?? undefined,
        );
      }
      // Use only the window the host already holds. Session boards bring their own rows.
      const nextRoster =
        connected && selectedBoard?.kind !== "sessions" ? host.sessions.rows : undefined;
      if (nextRoster !== roster) {
        roster = nextRoster;
        sessions = indexWorkboardSessions(roster ?? []);
      }
      const onNewBoard = () => {
        boardDraft = createNewBoardDraft(classificationSlotsFromBoards(state.boards));
        publishPresentation();
      };
      const workboardProps: WorkboardProps & { onRefresh: () => void } = {
        getRecoveryStorage: () => host.recoveryStorage,
        initialError,
        overlayOpen: Boolean(boardDraft),
        presented: context.presented,
        detailBoardAutomation: detailJobId ? automations.get(detailJobId)?.state : undefined,
        host: workboard,
        client: connected ? host : null,
        controlUi: host,
        connected,
        canWrite: host.connection.canWrite,
        canGrant: host.connection.canGrant,
        canModelOverride: host.connection.canAdmin,
        agentsList,
        defaultAgentId,
        sessions,
        sessionResolution,
        interactionSessions: dockSessions.snapshot.sessions,
        scopeAgentId: scope,
        onClearAgentScope: () => host.agents.setScope(null),
        showAgentFilter: false,
        onOpenSession: host.sessions.open,
        onRefresh: () => {
          for (const read of automations.values()) {
            read.needsRefresh = true;
          }
          void refreshMetadata();
          sessionResolver.refresh();
          dockSessions.refresh();
          void refreshCards("manual");
        },
        onNavigate: navigateBoard,
        onNewBoard,
        onRequestUpdate: publishPresentation,
      };
      state.agentFilter = normalizeActiveAgentFilter(
        buildAgentFilterOptions(agentsList, state.cards),
        state.agentFilter,
      );
      reconcileSelectionScope(workboardProps);
      setPresentation({
        workboardProps,
        selectedBoard,
        boardAutomation: selectedBoard?.automationJobId
          ? automations.get(selectedBoard.automationJobId)?.state
          : undefined,
        unavailableTarget:
          selectedBoard === undefined && workboard.boardsReady
            ? "board"
            : selectedBoard !== undefined && lastLinkedCard && linkedCardUnavailable
              ? "card"
              : undefined,
        pageError,
        boards: state.boards,
        boardDraft,
        revision: ++revision,
      });
    };
    const editBoard = (selected: Parameters<typeof createBoardDraft>[0], openScope = false) => {
      boardDraft = createBoardDraft(
        {
          ...selected,
          ...(sessionsBoard.snapshot?.board.id === selected.id ? sessionsBoard.snapshot.board : {}),
        },
        openScope,
      );
      publishPresentation();
    };
    const scopeSessionChoices = () => {
      void presentation()?.revision;
      return workboardScopeSessionChoices(sessionsBoard.snapshot?.sessions, host.sessions.rows);
    };
    const liveClient = () => {
      void presentation()?.revision;
      return host.connection.connected ? host : null;
    };
    function PageHeading() {
      const board = () => presentation()?.selectedBoard;
      // The open board's read carries the newest saved scope; the board list may lag it.
      const boardScope = () => {
        void presentation()?.revision;
        const selected = board();
        return sessionsBoard.snapshot?.board.id === selected?.id
          ? sessionsBoard.snapshot?.board.sessions?.scope
          : selected?.sessions?.scope;
      };
      return (
        <div
          class="workboard-heading__identity"
          tabindex="-1"
          ref={(element) => {
            heading = element;
          }}
        >
          <div class="page-title workboard-page-title">
            <Show when={board()?.icon ? board() : undefined}>
              {(selected) => (
                <WorkboardBoardGlyph board={selected()} class="workboard-board-glyph--header" />
              )}
            </Show>
            <span>
              {board()
                ? workboardBoardName(board()!)
                : presentation()?.selectedBoard === null
                  ? t("workboard.allBoards")
                  : "Workboard"}
            </span>
            <Show when={board() && presentation()?.workboardProps.canWrite}>
              <button
                class="btn btn--icon workboard-board-edit"
                type="button"
                aria-label={t("workboard.editBoard")}
                title={t("workboard.editBoard")}
                onClick={() => {
                  const selected = board();
                  if (selected) {
                    editBoard(selected);
                  }
                }}
              >
                {icons.penLine}
              </button>
            </Show>
            <VoiceBoardControl
              host={host}
              board={board()}
              boardAgent={(id) => sessionsBoard.voiceConversation(id)}
              boardAgentTarget={(id) => sessionsBoard.voiceConversationTarget(id)}
            />
          </div>
          <Show when={board()?.kind === "sessions"}>
            <SessionsScopeHeading
              scope={boardScope()}
              client={liveClient()}
              canEdit={Boolean(presentation()?.workboardProps.canWrite)}
              onEdit={() => {
                const selected = board();
                if (selected) {
                  editBoard(selected, true);
                }
              }}
            />
          </Show>
          <BoardAutomationHeading
            automation={presentation()?.boardAutomation}
            revision={presentation()?.revision}
          />
        </div>
      );
    }
    function ScopeControl() {
      const agents = () =>
        presentation()?.workboardProps.agentsList?.agents.filter(
          (agent) => agent.kind !== "system",
        ) ?? [];
      const scope = () => presentation()?.workboardProps.scopeAgentId;
      const missing = () => scope() && !agents().some((agent) => agent.id === scope());
      return (
        <Show when={agents().length > 1 || scope()}>
          <AgentPicker
            class="workboard-scope"
            options={[
              { value: "", label: t("workboard.allAgents"), icon: "users" },
              ...agents().map((agent) => ({
                value: agent.id,
                label: agent.name ?? agent.identity?.name ?? agent.id,
                agent,
              })),
              ...(missing() ? [{ value: scope()!, label: scope()!, agent: { id: scope()! } }] : []),
            ]}
            value={scope() ?? ""}
            variant="compact"
            accessibleLabel={t("workboard.agentFilter")}
            onSelect={(value) => host.agents.setScope(value || null)}
          />
        </Show>
      );
    }
    function Page() {
      const onFocusTarget = (element: HTMLElement) => {
        focusTarget = element;
      };
      const canWrite = () => {
        void presentation()?.revision;
        return (
          !disposed &&
          !context.signal.aborted &&
          host.connection.connected &&
          host.connection.canWrite
        );
      };
      return (
        <Show when={presentation()}>
          {(current) => (
            <>
              <Switch
                fallback={
                  <WorkboardView
                    {...current().workboardProps}
                    revision={current().revision}
                    heading={<PageHeading />}
                    scopeControl={() => <ScopeControl />}
                    onFocusTarget={onFocusTarget}
                  />
                }
              >
                <Match when={current().unavailableTarget}>
                  <WorkboardUnavailableTarget
                    kind={current().unavailableTarget!}
                    boardId={current().selectedBoard?.id}
                    heading={<PageHeading />}
                    navigation={host.navigation}
                    onFocusTarget={onFocusTarget}
                  />
                </Match>
                <Match when={current().selectedBoard?.kind === "sessions"}>
                  <SessionsBoard
                    board={current().selectedBoard!}
                    boards={current().boards}
                    controller={sessionsBoard}
                    host={host}
                    revision={current().revision}
                    heading={<PageHeading />}
                    scopeControl={<ScopeControl />}
                    pageError={current().pageError}
                    overlayOpen={Boolean(current().boardDraft)}
                    onNewBoard={() => current().workboardProps.onNewBoard?.()}
                    onEditBoard={() => editBoard(current().selectedBoard!, true)}
                    onBoardChange={navigateBoard}
                  />
                </Match>
              </Switch>
              {/* Keyed: one draft object lives for one dialog, so closing never reads a cleared draft. */}
              <Show when={current().unavailableTarget !== "board" && current().boardDraft} keyed>
                {(draft) => (
                  <BoardModal
                    draft={draft}
                    automation={
                      current().selectedBoard?.id === draft.id
                        ? current().boardAutomation
                        : undefined
                    }
                    revision={current().revision}
                    pageError={
                      current().selectedBoard?.kind === "sessions" ? current().pageError : undefined
                    }
                    onSaveError={boardSaveError}
                    client={liveClient()}
                    sessions={scopeSessionChoices()}
                    canWrite={canWrite()}
                    onChange={publishPresentation}
                    onCancel={() => {
                      boardSaveError();
                      boardDraft = null;
                      publishPresentation();
                    }}
                    onSaved={(board) => {
                      if (disposed) {
                        return;
                      }
                      const creating = boardDraft?.create;
                      const savedNavigation = navigationGeneration;
                      boardDraft = null;
                      if (creating) {
                        invalidateWorkboardLoads(workboard);
                        registerBoardNavigation(board);
                        host.ui.pinNavigation(`board-${board.id}`);
                      }
                      void refreshWorkboard({
                        host: workboard,
                        client: host,
                        source: "manual",
                      }).then(() => {
                        if (
                          disposed ||
                          !context.presented ||
                          savedNavigation !== navigationGeneration
                        ) {
                          return;
                        }
                        if (creating) {
                          navigateBoard(board.id);
                        } else if (
                          state.boards.find((candidate) => candidate.id === state.boardFilter)
                            ?.kind === "sessions"
                        ) {
                          void sessionsBoard.read();
                        }
                      });
                      publishPresentation();
                    }}
                  />
                )}
              </Show>
            </>
          )}
        </Show>
      );
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        resumeWorkboardLiveRefresh(workboard);
      }
    };
    const unsubscribeHost = host.subscribe(() => {
      if (disposed) {
        return;
      }
      synchronizeConnection();
      publishPresentation();
    });
    const unsubscribeState = workboard.subscribe((deletedBoardId) => {
      if (context.presented && deletedBoardId === routeBoardId()) {
        navigateBoard(state.boards.find((board) => !board.archivedAt)?.id);
      }
      publishPresentation();
    });
    const unsubscribeEvents = host.onEvent(WORKBOARD_CHANGED_EVENT, (payload) => {
      if (!disposed && connected && context.presented && !sessionsBoard.hasCurrent(payload)) {
        handleWorkboardChanged(workboard, payload);
      }
    });
    const unsubscribeCron = host.onEvent("cron", (payload) => {
      if (
        disposed ||
        !connected ||
        !context.presented ||
        !isRecord(payload) ||
        typeof payload.jobId !== "string"
      ) {
        return;
      }
      const read = automations.get(payload.jobId);
      if (!read) {
        return;
      }
      if (payload.action === "removed") {
        automations.delete(payload.jobId);
      } else {
        read.needsRefresh = true;
      }
      publishPresentation();
    });
    const stopVisibility = listen(document, "visibilitychange", onVisibilityChange);
    update();
    const disposeRoot = render(() => <Page />, container);
    return {
      focus() {
        if (!disposed && context.presented) {
          (focusTarget?.isConnected ? focusTarget : heading)?.focus();
        }
      },
      update(next) {
        const changedBoard =
          context.props.boardId !== next.props.boardId ||
          context.props.boardFilter !== next.props.boardFilter;
        if (changedBoard) {
          pendingLinkedCard = undefined;
          lastLinkedCard = undefined;
        }
        if (
          changedBoard ||
          context.presented !== next.presented ||
          context.props.cardId !== next.props.cardId
        ) {
          navigationGeneration += 1;
        }
        context = next;
        publishPresentation();
      },
      dispose() {
        disposed = true;
        actionError();
        arrivalsError();
        actionResult();
        boardSaveError();
        if (lastLinkedCard && state.detailCardId === lastLinkedCard) {
          state.detailCardId = null;
        }
        metadataGeneration += 1;
        unsubscribeHost();
        unsubscribeState();
        unsubscribeEvents();
        unsubscribeCron();
        sessionsBoard.dispose();
        sessionResolver.dispose();
        dockSessions.dispose();
        stopVisibility();
        stop();
        disposeRoot();
      },
    };
  };
}

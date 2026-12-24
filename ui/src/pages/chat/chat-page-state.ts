import { createEffect, createMemo, onCleanup, onSettled } from "solid-js";
import type { ApplicationContext } from "../../app/context.ts";
import { mergeChatPageChrome, mobileNavLayoutMediaQuery } from "../../app/mobile-nav-layout.ts";
import { nativeEmbedHost } from "../../app/native-web-chrome.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { createMcpAppUnmountGate } from "../../components/mcp-app-unmount.ts";
import { UI_COMMAND_EVENT, type UiCommandDetail } from "../../components/panel-toggle-contract.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectOwner, projectSource } from "../../lib/reactive/projection.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  resolveUiGlobalAliasAgentId,
} from "../../lib/sessions/session-key.ts";
import { stillOwnsCanonicalLocation } from "./chat-canonical-location.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { ChatPageCloseFocus } from "./chat-page-close-focus.ts";
import { createChatPageDropIndicator } from "./chat-page-drop-indicator.ts";
import {
  navigateChatPage,
  ownedChatPaneRouteData,
  ownedChatPaneSessionKey,
  sameChatPaneRoute,
} from "./chat-page-navigation.ts";
import {
  type ChatPageSnapshot,
  chatPagePaneOwnerKeys,
  createChatPageSnapshot,
} from "./chat-page-pane-render.tsx";
import { ChatPageRetainedSessions } from "./chat-page-retained-sessions.ts";
import type { ChatPageHost, ChatPageProps } from "./chat-page-types.ts";
import { resumeStagedPanes } from "./chat-pane-attachment-handoff.ts";
import { chatPanesWithin } from "./chat-pane-elements.ts";
import { preparePaneSessionHandoff, type PaneSessionChangeOptions } from "./chat-pane-shared.ts";
import { bindChatPageSession } from "./chat-state-route.ts";
import { createChatViewerPresence } from "./chat-viewer-presence.ts";
import { RouteDraftComposerFocus } from "./route-draft-focus-handoff.ts";
import { locationWithoutDraft } from "./route-draft.ts";
import type { SessionChatRouteData } from "./route-loader.ts";
import { observeChatCache, type ChatMessageCache } from "./session-message-cache.ts";
import { createSessionPrefetch } from "./session-prefetch.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
import type { SplitDropZone } from "./split-drop-zone.ts";
import type { ChatSplitLayout, ChatSplitPane } from "./split-layout-types.ts";
import {
  applyUiCommandToSplitLayout,
  closePane,
  findPane,
  insertPane,
  panesOf,
  resizeColumns,
  resizePanes,
  setActivePane,
  setPaneSession,
  singlePaneLayout,
} from "./split-layout.ts";
export function createChatPageState(
  host: ChatPageHost,
  props: ChatPageProps,
  application: ApplicationContext,
) {
  const context = () => host.context ?? application;
  const presentationSources = createMemo(() => {
    const source = props.context ?? application;
    return [
      projectOwner(source.gateway, (gateway) => gateway.snapshot.hello, Object.is),
      projectOwner(source.placementStartup, (startup) => startup),
      projectSource(source.chatSubmissions, {
        read: (owner) => owner.creation,
        subscribe: (owner, notify) => owner.subscribeCreate(notify),
        equality: "revision",
      }),
      ...(source.nativeConversation
        ? [projectOwner(source.nativeConversation, (native) => native.presentation)]
        : []),
    ];
  });
  const nativeConversation = nativeEmbedHost()?.surface === "conversation";
  const mediaQuery = window.matchMedia(
    document.documentElement.hasAttribute("data-ipad-browser") ? "all" : "(max-width: 1099px)",
  );
  const mobileNavMediaQuery = window.matchMedia(mobileNavLayoutMediaQuery());
  const state: {
    splitLayout: ChatSplitLayout | undefined;
    narrow: boolean;
    webNavigation: boolean;
    mounted: boolean;
    consumedDraftData: SessionChatRouteData | null;
    classicColumnId: string;
    classicPaneId: string;
  } = projectChatFields({
    splitLayout: nativeConversation ? undefined : loadSettings().chatSplitLayout,
    narrow: mediaQuery.matches,
    webNavigation: mobileNavMediaQuery.matches && !nativeConversation,
    mounted: host.isConnected,
    consumedDraftData: null,
    classicColumnId: "c1",
    classicPaneId: "p1",
  });
  let disposed = false;
  let wasConversationPresented = false;
  let routeHref = window.location.href;
  let unboundRoute: SessionChatRouteData | undefined;
  let processedRouteData: SessionChatRouteData | undefined;
  const draftFocus = new RouteDraftComposerFocus(host);
  const messageCache: ChatMessageCache = new Map();
  const snapshotStore = new SessionSnapshotStore(messageCache);
  const closeFocus = new ChatPageCloseFocus(host);
  const mcpAppUnmountGate = createMcpAppUnmountGate<ChatPageSnapshot | null>();
  const mcpRetirement = projectOwner(mcpAppUnmountGate, (gate) => gate.retiring);
  const viewerPresence = createChatViewerPresence();
  const retainedSessions = new ChatPageRetainedSessions(host, {
    context,
    presented: conversationPresented,
    routeHref: () => routeHref,
    layout: () => state.splitLayout ?? classicLayout(),
    narrow: () => state.narrow,
    selectReplacement: (paneId, sourceSessionKey, sessionKey) =>
      handlePaneSessionChange(paneId, sourceSessionKey, sessionKey),
    adoptNavigation: adoptPaneNavigation,
    warmSnapshot: (sessionKey, agentId) => prefetch.warm(sessionKey, agentId),
  });
  const retention = projectOwner(retainedSessions, (owner) => owner);
  const sessionDrop = createChatPageDropIndicator(host, {
    basePath: () => context().basePath,
    sessionSplitAvailable,
    applySessionDrop,
  });
  const prefetch = createSessionPrefetch(host, messageCache, snapshotStore, context);

  function conversationPresented(presented = host.presented): boolean {
    const presentation = context().nativeConversation?.presentation;
    return presented && (!presentation || presentation.visible);
  }

  function pendingCreate(data = host.data): boolean {
    return data?.creation?.admitted === false;
  }

  function sessionSplitAvailable(): boolean {
    return (
      host.presented &&
      !pendingCreate() &&
      !state.narrow &&
      !nativeConversation &&
      Boolean(host.data?.sessionKey?.trim())
    );
  }

  function paneData(data = host.data): SessionChatRouteData {
    return state.splitLayout && !pendingCreate(data)
      ? ownedChatPaneRouteData(context(), data)
      : data;
  }

  function singleBoundPane(): ChatSplitPane | undefined {
    const panes = state.splitLayout ? panesOf(state.splitLayout) : [];
    const pane = panes.length === 1 ? panes[0] : undefined;
    return pane && !retainedSessions.unboundPaneIds.has(pane.id) ? pane : undefined;
  }

  function routeLayout(): ChatSplitLayout {
    return state.splitLayout && props.data?.creation?.admitted && props.data !== processedRouteData
      ? setPaneSession(state.splitLayout, state.splitLayout.activePaneId, paneData().sessionKey)
      : (state.splitLayout ?? classicLayout());
  }

  function updated(presentationChanged: boolean, renderedSnapshot: ChatPageSnapshot | null) {
    prefetch.sync();
    if (wasConversationPresented && !conversationPresented()) {
      retainedSessions.suspend();
      sessionDrop.clear();
    }
    wasConversationPresented = conversationPresented();
    if (!conversationPresented() || pendingCreate()) {
      closeFocus.clear();
      viewerPresence.clear();
      return;
    }
    const layout = routeLayout();
    resumeStagedPanes(chatPanesWithin(host), layout, state.narrow);
    viewerPresence.sync(context().gateway, layout, state.narrow, unwatchedPaneIds(layout));
    closeFocus.restore(state.splitLayout, mcpAppUnmountGate.retiring);
    const data = paneData();
    const activePane = state.splitLayout
      ? findPane(state.splitLayout, state.splitLayout.activePaneId)?.pane
      : null;
    const activeSessionKey = state.splitLayout ? (activePane?.sessionKey ?? null) : undefined;
    const routeHandoffRendered = draftFocus.rendered(
      data,
      activeSessionKey,
      state.consumedDraftData,
    );
    const routeChanged = props.data !== processedRouteData;
    if (data && (routeChanged || presentationChanged)) {
      processedRouteData = props.data;
      routeHref = window.location.href;
      if (
        data?.canonicalLocation &&
        stillOwnsCanonicalLocation(data.canonicalLocationSource, state.consumedDraftData === data)
      ) {
        context().replace(
          data.face ?? "chat",
          state.consumedDraftData === data
            ? locationWithoutDraft(data.canonicalLocation)
            : data.canonicalLocation,
        );
        return;
      }
      void data?.canonicalLocationReady?.then((location) => {
        if (
          location &&
          !disposed &&
          props.presented &&
          paneData() === data &&
          stillOwnsCanonicalLocation(data.canonicalLocationSource, state.consumedDraftData === data)
        ) {
          const canonical =
            state.consumedDraftData === data ? locationWithoutDraft(location) : location;
          context().replace(data.face ?? "chat", canonical);
        }
      });
      if (routeChanged || !singleBoundPane()) {
        syncRouteToActivePane();
      }
      syncRouteBindings();
      retainedSessions.settleRoute();
    }
    if (data && routeHandoffRendered && renderedSnapshot?.options.pane.data === data) {
      const pane = retainedSessions.findPane(renderedSnapshot.layout.activePaneId, data.sessionKey);
      const draftRouteHref = routeHref;
      if (pane) {
        void Promise.resolve(pane.updateComplete).then(() => {
          if (
            !disposed &&
            conversationPresented() &&
            window.location.href === draftRouteHref &&
            paneData() === data &&
            state.consumedDraftData !== data
          ) {
            draftFocus.beforeDraftCleanup(data);
            state.consumedDraftData = data;
            updateRoute(data.sessionKey, true, data.face ?? "chat");
          }
        });
      }
    }
    const singlePane = singleBoundPane();
    const singleColumn = state.splitLayout?.columns[0];
    if (
      singlePane &&
      singleColumn &&
      !mcpAppUnmountGate.retiring &&
      areUiSessionKeysEquivalent(singlePane.sessionKey, data?.sessionKey ?? "")
    ) {
      state.classicColumnId = singleColumn.id;
      state.classicPaneId = singlePane.id;
      persistLayout(undefined);
    }
  }

  const handleViewportChange = () => {
    if (!state.narrow && mediaQuery.matches) {
      sessionDrop.clear();
    }
    state.narrow = mediaQuery.matches;
    state.webNavigation = mobileNavMediaQuery.matches && !nativeConversation;
  };

  const handleUiCommand = (event: Event) => {
    if (!props.presented || pendingCreate() || !(event instanceof CustomEvent)) {
      return;
    }
    // SAFETY: UI_COMMAND_EVENT comes from the validated Gateway adapter or typed local actions.
    const { command, sessionKey: sourceSessionKey, agentId } = event.detail as UiCommandDetail;
    if (
      command.kind !== "navigate" &&
      command.kind !== "split" &&
      command.kind !== "focus" &&
      command.kind !== "close-pane"
    ) {
      return;
    }
    const sessionKey = ownedChatPaneSessionKey(context(), command.sessionKey, agentId);
    if (command.kind === "navigate") {
      event.preventDefault();
      if (
        state.splitLayout &&
        retainedSessions.unboundPaneIds.has(state.splitLayout.activePaneId)
      ) {
        adoptPaneNavigation(state.splitLayout.activePaneId, sessionKey, agentId);
      }
      updateRoute(sessionKey, false, undefined, agentId);
      return;
    }
    if (command.kind === "split" && (state.narrow || nativeConversation)) {
      return;
    }

    const currentSessionKey = ownedChatPaneRouteData(context(), props.data)?.sessionKey?.trim();
    const layout =
      state.splitLayout ??
      (command.kind === "split" && currentSessionKey
        ? classicLayout(currentSessionKey)
        : undefined);
    if (!layout) {
      return;
    }
    if (command.kind === "close-pane") {
      const targetPane = panesOf(layout).find((pane) => pane.sessionKey === sessionKey);
      if (!targetPane) {
        return;
      }
      event.preventDefault();
      closeSplitPane(layout, targetPane.id);
      return;
    }
    const next = applyUiCommandToSplitLayout(
      layout,
      { ...command, sessionKey },
      sourceSessionKey ? ownedChatPaneSessionKey(context(), sourceSessionKey, agentId) : undefined,
    );
    if (next === layout) {
      return;
    }
    event.preventDefault();
    persistLayout(next);
    const activePane = next && findPane(next, next.activePaneId)?.pane;
    if (activePane) {
      updateRouteToPane(activePane);
    }
  };

  function syncRouteToActivePane() {
    const layout = state.splitLayout;
    const sessionKey = paneData()?.sessionKey?.trim();
    if (!layout || !sessionKey || pendingCreate()) {
      return;
    }
    const activePane = findPane(layout, layout.activePaneId)?.pane;
    if (!activePane || activePane.sessionKey === sessionKey) {
      return;
    }
    if (paneCreating(activePane)) {
      const routed = panesOf(layout).find((pane) =>
        areUiSessionKeysEquivalent(pane.sessionKey, sessionKey),
      );
      if (routed) {
        persistLayout(setActivePane(layout, routed.id));
        return;
      }
      const target =
        findPane(layout, draftSources.get(activePane.id)?.paneId ?? "")?.pane ??
        panesOf(layout).find((pane) => !paneCreating(pane));
      if (target) {
        retainedSessions.bindPane(target.id);
        persistLayout(setActivePane(setPaneSession(layout, target.id, sessionKey), target.id));
      } else {
        persistLayout(insertPane(layout, activePane.id, sessionKey, "left"));
      }
      return;
    }
    if (
      retainedSessions.unboundPaneIds.has(activePane.id) &&
      retainedSessions.wasPendingAtFocus()
    ) {
      unboundRoute = paneData();
    }
    if (
      retainedSessions.unboundPaneIds.has(activePane.id) &&
      sameChatPaneRoute(context(), unboundRoute, paneData())
    ) {
      return;
    }
    retainedSessions.bindPane(activePane.id);
    persistLayout(setPaneSession(layout, activePane.id, sessionKey));
  }

  function syncRouteBindings(agentId = host.data?.agentId) {
    if (!host.presented || pendingCreate()) {
      return;
    }
    const activePane =
      state.splitLayout && findPane(state.splitLayout, state.splitLayout.activePaneId)?.pane;
    const routeKey = (activePane?.sessionKey ?? host.data?.sessionKey)?.trim();
    if (
      routeKey &&
      (!activePane ||
        (!retainedSessions.unboundPaneIds.has(activePane.id) && !paneCreating(activePane)))
    ) {
      bindChatPageSession(context(), routeKey, agentId);
    }
  }

  function adoptPaneNavigation(paneId: string, sessionKey: string, agentId?: string): void {
    if (!state.splitLayout || (isUiGlobalSessionKey(sessionKey) && !agentId?.trim())) {
      return;
    }
    retainedSessions.bindPane(paneId);
    unboundRoute = undefined;
    persistLayout(
      setPaneSession(
        state.splitLayout,
        paneId,
        ownedChatPaneSessionKey(context(), sessionKey, agentId),
      ),
      agentId,
    );
  }

  function persistLayout(layout: ChatSplitLayout | undefined, agentId?: string) {
    state.splitLayout = layout;
    patchSettings({
      chatSplitLayout: singleBoundPane() ? undefined : withoutCreatingPanes(layout),
    });
    syncRouteBindings(agentId);
  }

  function updateRoute(
    sessionKey: string,
    replace = false,
    explicitFace?: BoardFace,
    agentId?: string,
  ) {
    if (props.presented) {
      navigateChatPage(context(), props.data, sessionKey, replace, explicitFace, agentId);
    }
  }

  const draftSources = new Map<string, { paneId: string; columnId: string }>();

  function creatingPaneIds(layout: ChatSplitLayout | undefined) {
    return (layout ? panesOf(layout) : []).filter(paneCreating).map((pane) => pane.id);
  }

  function unwatchedPaneIds(layout: ChatSplitLayout): ReadonlySet<string> {
    return new Set([...retainedSessions.unboundPaneIds, ...creatingPaneIds(layout)]);
  }

  function withoutPaneWidth(layout: ChatSplitLayout, paneId: string): ChatSplitLayout {
    const location = findPane(layout, paneId);
    if (!location) {
      return layout;
    }
    const recorded = draftSources.get(paneId);
    const source = recorded ? findPane(layout, recorded.paneId) : undefined;
    const sourceColumn = recorded
      ? layout.columns.findIndex((column) => column.id === recorded.columnId)
      : -1;
    const solo = location.column.panes.length === 1;
    const weights = [...(solo ? layout.columnWeights : location.column.paneWeights)];
    const index = solo ? location.columnIndex : location.paneIndex;
    const sourceIndex = solo
      ? (source?.columnIndex ?? (sourceColumn >= 0 ? sourceColumn : undefined))
      : source?.columnIndex === location.columnIndex
        ? source.paneIndex
        : undefined;
    const neighbor = sourceIndex ?? (index > 0 ? index - 1 : index + 1);
    weights[neighbor] = (weights[neighbor] ?? 0) + (weights[index] ?? 0);
    weights[index] = 0;
    return solo
      ? { ...layout, columnWeights: weights }
      : {
          ...layout,
          columns: layout.columns.with(location.columnIndex, {
            ...location.column,
            paneWeights: weights,
          }),
        };
  }

  function withoutCreatingPanes(layout: ChatSplitLayout | undefined) {
    let saved = layout;
    const draftActive = layout?.activePaneId;
    for (const id of creatingPaneIds(layout)) {
      saved = saved && closePane(withoutPaneWidth(saved, id), id, retainedSessions.unboundPaneIds);
    }
    if (
      saved &&
      layout &&
      draftActive !== undefined &&
      saved !== layout &&
      !findPane(saved, draftActive)
    ) {
      const routeKey = paneData()?.sessionKey ?? "";
      const routed =
        panesOf(saved).find((pane) => areUiSessionKeysEquivalent(pane.sessionKey, routeKey)) ??
        findPane(saved, draftSources.get(draftActive)?.paneId ?? "")?.pane;
      if (routed) {
        saved = setActivePane(saved, routed.id);
      }
    }
    return saved;
  }

  function paneCreating(pane: ChatSplitPane): boolean {
    return context().chatSubmissions.creationFor(pane.sessionKey)?.admitted === false;
  }

  function updateRouteToPane(pane: ChatSplitPane): void {
    if (paneCreating(pane)) {
      return;
    }
    if (retainedSessions.unboundPaneIds.has(pane.id)) {
      retainedSessions.capturePendingNavigation();
      unboundRoute = paneData();
      return;
    }
    unboundRoute = undefined;
    const mounted = retainedSessions.findPane(pane.id, pane.sessionKey);
    updateRoute(pane.sessionKey, true, mounted?.captureNavigationFace?.());
  }

  function applySessionDrop(sessionKey: string, paneId: string, zone: SplitDropZone): void {
    if (!state.splitLayout && zone === "center") {
      updateRoute(sessionKey);
      return;
    }
    const layout =
      state.splitLayout ?? classicLayout(ownedChatPaneRouteData(context(), props.data)?.sessionKey);
    const targetPaneId = state.splitLayout ? paneId : state.classicPaneId;
    const pane = findPane(layout, targetPaneId)?.pane;
    if (!pane || (!state.splitLayout && !pane.sessionKey)) {
      return;
    }
    if (zone === "center" && pane.sessionKey === sessionKey) {
      return;
    }
    persistLayout(
      zone === "center"
        ? setPaneSession(setActivePane(layout, targetPaneId), targetPaneId, sessionKey)
        : insertPane(layout, targetPaneId, sessionKey, zone),
    );
    updateRoute(sessionKey, true);
  }

  const handleFocusPane = (paneId: string, intent?: "review-edit") => {
    const layout = state.splitLayout;
    const canFocus = !pendingCreate() && (props.presented || intent === "review-edit");
    if (!canFocus || !layout || layout.activePaneId === paneId) {
      return;
    }
    const pane = findPane(layout, paneId)?.pane;
    if (!pane || paneCreating(pane)) {
      return;
    }
    persistLayout(setActivePane(layout, paneId));
    updateRouteToPane(pane);
  };

  const handlePaneSessionChange = (
    paneId: string,
    sourceSessionKey: string,
    sessionKey: string,
    options?: PaneSessionChangeOptions,
  ): boolean => {
    let trimmed = sessionKey.trim();
    if (!props.presented || !trimmed || window.location.href !== routeHref) {
      return false;
    }
    const resolvedLayout = state.splitLayout ?? classicLayout();
    const pane = findPane(resolvedLayout, paneId)?.pane;
    if (!pane || !areUiSessionKeysEquivalent(pane.sessionKey, sourceSessionKey)) {
      return false;
    }
    if (options?.splitRight) {
      if (resolvedLayout.activePaneId !== paneId) {
        return false;
      }
      const parentLayout =
        state.splitLayout ??
        classicLayout(ownedChatPaneRouteData(context(), props.data)?.sessionKey);
      const next = insertPane(parentLayout, paneId, trimmed, "right");
      const pending = options.splitRight.pending;
      if (pending) {
        const newPaneId = next.activePaneId;
        const ownsPane = () => {
          const layout = state.splitLayout;
          const located = layout && findPane(layout, newPaneId)?.pane;
          return layout && located?.sessionKey === trimmed ? layout : undefined;
        };
        draftSources.set(newPaneId, {
          paneId,
          columnId: findPane(next, paneId)?.column.id ?? "",
        });
        persistLayout(setActivePane(next, paneId));
        pending({
          visible: () => !state.narrow || state.splitLayout?.activePaneId === newPaneId,
          selected: () => {
            const active = state.splitLayout?.activePaneId;
            return active === paneId || active === newPaneId;
          },
          activate: () => {
            const layout = ownsPane();
            if (layout) {
              persistLayout(setActivePane(layout, newPaneId));
            }
          },
          isOpen: () => ownsPane() !== undefined,
          open: (draft, requestedForeground, restore) => {
            const layout = ownsPane();
            if (!layout) {
              return;
            }
            const source = findPane(layout, paneId)?.pane;
            const foreground =
              props.presented &&
              window.location.href === routeHref &&
              (requestedForeground ??
                (layout.activePaneId === newPaneId ||
                  (layout.activePaneId === paneId &&
                    source !== undefined &&
                    areUiSessionKeysEquivalent(source.sessionKey, sourceSessionKey))));
            preparePaneSessionHandoff(context(), newPaneId, trimmed, {
              draft,
              focus: foreground,
              attachments: [],
              ...restore,
            });
            if (foreground) {
              persistLayout(setActivePane(layout, newPaneId));
              updateRoute(trimmed, true);
            } else if (layout.activePaneId === newPaneId) {
              const routeKey = paneData()?.sessionKey ?? "";
              const routed =
                panesOf(layout).find(
                  (candidate) =>
                    candidate.id !== newPaneId &&
                    areUiSessionKeysEquivalent(candidate.sessionKey, routeKey),
                ) ?? source;
              persistLayout(routed ? setActivePane(layout, routed.id) : layout);
            } else {
              persistLayout(layout);
            }
          },
          close: () => {
            const layout = ownsPane();
            if (layout) {
              closeSplitPane(layout, newPaneId, true);
            }
          },
        });
        return true;
      }
      const restore = options.splitRight.restore;
      preparePaneSessionHandoff(context(), next.activePaneId, trimmed, {
        draft: options.splitRight.draft,
        focus: true,
        attachments: [],
        ...restore,
      });
      persistLayout(next);
      updateRoute(trimmed, true);
      return true;
    }
    if (
      isUiGlobalSessionKey(trimmed) &&
      resolveUiGlobalAliasAgentId(
        {
          agentsList: context().agents.state.agentsList,
          hello: context().gateway.snapshot.hello,
        },
        pane.sessionKey,
      )
    ) {
      trimmed = pane.sessionKey;
    }
    if (!state.splitLayout) {
      if (areUiSessionKeysEquivalent(pane.sessionKey, trimmed)) {
        syncRouteBindings();
        return true;
      }
      updateRoute(trimmed, options?.replace);
      return true;
    }
    if (pane.sessionKey === trimmed) {
      return true;
    }
    persistLayout(setPaneSession(resolvedLayout, paneId, trimmed));
    if (resolvedLayout.activePaneId === paneId) {
      updateRoute(trimmed, options?.replace);
    }
    return true;
  };

  const handlePaneFaceChange = (paneId: string, sessionKey: string, face: BoardFace): void => {
    if (!props.presented) {
      return;
    }
    const selectedSessionKey = findPane(state.splitLayout ?? classicLayout(), paneId)?.pane
      .sessionKey;
    if (!selectedSessionKey || !areUiSessionKeysEquivalent(selectedSessionKey, sessionKey)) {
      return;
    }
    if (
      (!state.splitLayout || state.splitLayout.activePaneId === paneId) &&
      areUiSessionKeysEquivalent(props.data.sessionKey, sessionKey) &&
      (props.data.face ?? "chat") === face
    ) {
      syncRouteBindings();
      return;
    }
    if (state.splitLayout && state.splitLayout.activePaneId !== paneId) {
      persistLayout(setActivePane(state.splitLayout, paneId));
    }
    updateRoute(sessionKey, false, face);
  };

  const openSplitView = () => handleSplit(state.classicPaneId, "right");

  function handleSplit(paneId: string, direction: "right" | "down") {
    const layout =
      state.splitLayout ??
      classicLayout(ownedChatPaneRouteData(context(), props.data)?.sessionKey?.trim());
    const pane = findPane(layout, paneId)?.pane;
    if (!pane?.sessionKey) {
      return;
    }
    persistLayout(insertPane(layout, paneId, pane.sessionKey, direction));
  }

  const handleSplitRight = (paneId: string) => handleSplit(paneId, "right");
  const handleSplitDown = (paneId: string) => handleSplit(paneId, "down");

  function closeSplitPane(layout: ChatSplitLayout, paneId: string, provisional = false): void {
    const single = singleBoundPane();
    if (single) {
      if (single.id === paneId && (provisional || paneCreating(single))) {
        retainedSessions.discardPane(paneId);
        persistLayout(undefined);
      }
      return;
    }
    const source = closeFocus.capture(paneId);
    const survivingPane = panesOf(layout).find((candidate) => candidate.id !== paneId);
    retainedSessions.discardPane(paneId);
    const closing = findPane(layout, paneId)?.pane;
    let next = closePane(
      closing && (provisional || paneCreating(closing)) ? withoutPaneWidth(layout, paneId) : layout,
      paneId,
      retainedSessions.unboundPaneIds,
    );
    if (!next && survivingPane) {
      const survivingLocation = findPane(layout, survivingPane.id);
      if (survivingLocation) {
        state.classicColumnId = survivingLocation.column.id;
        state.classicPaneId = survivingPane.id;
        if (!areUiSessionKeysEquivalent(survivingPane.sessionKey, paneData()?.sessionKey ?? "")) {
          next = classicLayout(survivingPane.sessionKey);
        }
      }
    }
    persistLayout(next);
    const activePane = next ? findPane(next, next.activePaneId)?.pane : survivingPane;
    if (activePane) {
      updateRouteToPane(activePane);
      if (source) {
        closeFocus.schedule(source, activePane, next);
      }
    }
  }

  const handleClosePane = (paneId: string) => {
    if (state.splitLayout) {
      closeSplitPane(state.splitLayout, paneId);
    }
  };

  function classicLayout(sessionKey = host.data?.sessionKey?.trim() ?? ""): ChatSplitLayout {
    return singlePaneLayout(state.classicColumnId, state.classicPaneId, sessionKey);
  }

  function render() {
    const layout = pendingCreate() ? classicLayout() : routeLayout();
    const retained = pendingCreate()
      ? retention.read().retainProvisional(panesOf(layout))
      : retention.read().retain(panesOf(layout));
    const nextPaneKeys = chatPagePaneOwnerKeys(context(), layout, retained);
    const renderValue = () => {
      const snapshotLayout: ChatSplitLayout = layout;
      const splitMode: boolean =
        !pendingCreate() && Boolean(state.splitLayout && !singleBoundPane());
      const retainedSessionKeys: ReadonlyMap<string, readonly (string | undefined)[]> = retained;
      const onboarding = state.mounted && host.closest(".shell--onboarding") !== null;
      return createChatPageSnapshot(snapshotLayout, {
        retainedSessions: retainedSessionKeys,
        unboundPaneIds: pendingCreate(props.data) ? undefined : retainedSessions.unboundPaneIds,
        pane: {
          presented: conversationPresented(props.presented),
          chatMessagesBySession: messageCache,
          sessionSnapshotStore: snapshotStore,
          consumedDraftData: state.consumedDraftData,
          context: context(),
          data: paneData(props.data),
          draftFocus,
          mergedChrome: mergeChatPageChrome(state.webNavigation, onboarding),
          narrow: state.narrow,
          navDrawerOpen: props.navDrawerOpen,
          gatewayStatus: props.gatewayStatus,
          onboarding,
          onClosePane: splitMode ? handleClosePane : undefined,
          onFaceChange: handlePaneFaceChange,
          onFocusPane: handleFocusPane,
          onOpenSplitView:
            splitMode || state.narrow || nativeConversation ? undefined : openSplitView,
          onPaneSessionChange: handlePaneSessionChange,
          onSessionDeleted: retainedSessions.removeSession,
          onSplitDown: splitMode ? handleSplitDown : undefined,
          onSplitRight: splitMode ? handleSplitRight : undefined,
          splitMode,
        },
        onResizePanes: (columnId, paneIndex, ratio) => {
          state.splitLayout = state.splitLayout
            ? resizePanes(state.splitLayout, columnId, paneIndex, ratio)
            : undefined;
        },
        onResizeColumns: (columnIndex, ratio) => {
          state.splitLayout = state.splitLayout
            ? resizeColumns(state.splitLayout, columnIndex, ratio)
            : undefined;
        },
        onResizeEnd: () => persistLayout(state.splitLayout),
      });
    };
    return mcpAppUnmountGate.render(JSON.stringify([...nextPaneKeys]), renderValue, () =>
      chatPanesWithin(host).filter((pane) => !nextPaneKeys.has(pane.dataset.mcpAppOwnerKey ?? "")),
    );
  }
  {
    host.toggleAttribute("data-native-conversation", nativeConversation);
    snapshotStore.connect();
    observeChatCache(messageCache, snapshotStore);
    retainedSessions.restore(state.splitLayout ? panesOf(state.splitLayout) : []);
    unboundRoute =
      state.splitLayout && retainedSessions.unboundPaneIds.has(state.splitLayout.activePaneId)
        ? paneData()
        : undefined;
    onCleanup(listen(window, UI_COMMAND_EVENT, handleUiCommand));
    retainedSessions.connect();
    syncRouteToActivePane();
    syncRouteBindings();
    if (conversationPresented() && !pendingCreate()) {
      const layout = state.splitLayout ?? classicLayout();
      viewerPresence.sync(context().gateway, layout, state.narrow, unwatchedPaneIds(layout));
    }
  }
  const snapshot = createMemo(() => {
    mcpRetirement.read();
    presentationSources().forEach((source) => source.read());
    return render();
  });
  onSettled(() => {
    state.mounted = host.isConnected;
    const stopViewport = listen(mediaQuery, "change", handleViewportChange);
    const stopNavigation = listen(mobileNavMediaQuery, "change", handleViewportChange);
    handleViewportChange();
    return () => {
      stopViewport();
      stopNavigation();
    };
  });
  let lastPresented = host.presented;
  createEffect(
    () => ({
      frame: snapshot(),
      presented: props.presented,
      layout: state.splitLayout,
      narrow: state.narrow,
    }),
    (next) => {
      let current = true;
      queueMicrotask(() => {
        if (!current || disposed) {
          return;
        }
        const changed = lastPresented !== next.presented;
        lastPresented = next.presented;
        updated(changed, next.frame);
      });
      return () => {
        current = false;
      };
    },
  );
  onCleanup(() => {
    disposed = true;
    closeFocus.clear();
    draftFocus.dispose();
    snapshotStore.disconnect();
    retainedSessions.disconnect();
  });
  return { snapshot, sessionSplitAvailable, sessionDrop };
}

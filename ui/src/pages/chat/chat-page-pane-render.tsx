import { expectDefined } from "@openclaw/normalization-core";
import type { JSX as SolidJSX } from "@solidjs/web";
import { createMemo, For, lazy, Loading, Show } from "solid-js";
import "../../components/resizable-divider.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { readDeletedSessionStartup } from "../../app/deleted-session-startup.ts";
import type { GatewayStatusProps } from "../../components/gateway-status.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner, projectSource } from "../../lib/reactive/projection.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
} from "../../lib/sessions/session-key.ts";
import type { DropIndicator } from "./chat-page-drop-indicator.ts";
import { registerUnboundPane } from "./chat-pane-elements.ts";
import type { PaneSessionChangeOptions } from "./chat-pane-shared.ts";
import { ChatPaneView } from "./chat-pane.tsx";
import { PendingSessionCreate } from "./pending-session-create-lazy.ts";
import type { RouteDraftComposerFocus } from "./route-draft-focus-handoff.ts";
import { routeDraft } from "./route-draft.ts";
import type { SessionChatRouteData } from "./route-loader.ts";
import type { ChatMessageCache } from "./session-message-cache.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";
import type { ChatSplitLayout, ChatSplitPane } from "./split-layout-types.ts";
import { findPane, splitRatio } from "./split-layout.ts";

const ChatDropPreview = lazy(() =>
  import("./chat-drop-preview.tsx").catch(() => ({ default: () => null })),
);

type ChatPagePaneRenderOptions = {
  active: boolean;
  presented: boolean;
  chatMessagesBySession: ChatMessageCache;
  sessionSnapshotStore: SessionSnapshotStore;
  consumedDraftData: SessionChatRouteData | null;
  context?: ApplicationContext;
  data?: SessionChatRouteData;
  draftFocus: RouteDraftComposerFocus;
  mergedChrome: boolean;
  narrow: boolean;
  navDrawerOpen: boolean;
  gatewayStatus?: GatewayStatusProps | null;
  onboarding: boolean;
  onClosePane?: (paneId: string) => void;
  onFaceChange: (paneId: string, sessionKey: string, face: BoardFace) => void;
  onFocusPane: (paneId: string, intent?: "review-edit") => void;
  onOpenSplitView?: () => void;
  onPaneSessionChange: (
    paneId: string,
    sourceSessionKey: string,
    sessionKey: string,
    options?: PaneSessionChangeOptions,
  ) => boolean;
  onSessionDeleted: (
    paneId: string,
    sessionKey: string,
    replacementSessionKey: string,
    preserveDraft?: boolean,
  ) => void;
  onSplitDown?: (paneId: string) => void;
  onSplitRight?: (paneId: string) => void;
  ownerKey: string;
  pane: ChatSplitPane;
  panePosition: { column: number; row: number };
  sessionSlots: readonly (string | undefined)[];
  splitMode: boolean;
  unbound: boolean;
  weight: number;
};

export function chatPagePaneOwnerKeys(
  context: ApplicationContext | undefined,
  layout: ChatSplitLayout,
  retainedSessions: ReadonlyMap<string, readonly (string | undefined)[]>,
): Set<string> {
  const nextPaneKeys = new Set<string>();
  for (const column of layout.columns) {
    for (const pane of column.panes) {
      const ownerKey = JSON.stringify([column.id, pane.id]);
      for (const sessionKey of retainedSessions.get(pane.id) ?? []) {
        if (
          sessionKey !== undefined &&
          (!context || !readDeletedSessionStartup(context, sessionKey))
        ) {
          nextPaneKeys.add(JSON.stringify([ownerKey, sessionKey]));
        }
      }
    }
  }
  return nextPaneKeys;
}

type SplitRenderOptions = {
  pane: Omit<
    ChatPagePaneRenderOptions,
    "active" | "ownerKey" | "pane" | "panePosition" | "sessionSlots" | "unbound" | "weight"
  >;
  retainedSessions: ReadonlyMap<string, readonly (string | undefined)[]>;
  unboundPaneIds?: ReadonlySet<string>;
  onResizePanes: (columnId: string, paneIndex: number, ratio: number) => void;
  onResizeColumns: (columnIndex: number, ratio: number) => void;
  onResizeEnd: () => void;
};
export function createChatPageSnapshot(layout: ChatSplitLayout, options: SplitRenderOptions) {
  const columns = layout.columns.map((column, columnIndex) => ({
    id: column.id,
    weight: expectDefined(layout.columnWeights[columnIndex], "rendered split column weight"),
    holdsActivePane: column.panes.some((pane) => pane.id === layout.activePaneId),
    dividerRatio:
      columnIndex < layout.columns.length - 1
        ? splitRatio(layout.columnWeights, columnIndex, "split column weight")
        : undefined,
    cells: column.panes.map((pane, paneIndex) => ({
      options: {
        ...options.pane,
        active: options.pane.presented && pane.id === layout.activePaneId,
        ownerKey: JSON.stringify([column.id, pane.id]),
        pane,
        panePosition: { column: columnIndex + 1, row: paneIndex + 1 },
        sessionSlots: options.retainedSessions.get(pane.id) ?? [],
        unbound: options.unboundPaneIds?.has(pane.id) ?? false,
        weight: expectDefined(column.paneWeights[paneIndex], "rendered split pane weight"),
      },
      dividerRatio:
        paneIndex < column.panes.length - 1
          ? splitRatio(column.paneWeights, paneIndex, "split pane weight")
          : undefined,
    })),
  }));
  return { layout, options, columns };
}
export type ChatPageSnapshot = ReturnType<typeof createChatPageSnapshot>;

function ChatPageSession(props: { options: ChatPagePaneRenderOptions; sessionKey: string }) {
  const visible = () =>
    props.sessionKey === props.options.pane.sessionKey ||
    areUiSessionKeysEquivalent(props.sessionKey, props.options.pane.sessionKey);
  const presented = () =>
    props.options.presented && visible() && (!props.options.narrow || props.options.active);
  const active = () => props.options.active && visible();
  const narrow = createMemo(() => props.options.narrow);
  const mergedChrome = createMemo(() => props.options.mergedChrome && active());
  const splitAction = createMemo(() => props.options.onOpenSplitView);
  const drawerOpen = createMemo(() => props.options.navDrawerOpen && active());
  const gatewayStatus = createMemo(() => (active() ? (props.options.gatewayStatus ?? null) : null));
  const viewport = {
    get narrow() {
      return narrow();
    },
    get mergedChrome() {
      return mergedChrome();
    },
    get onOpenSplitView() {
      return splitAction();
    },
    get navDrawerOpen() {
      return drawerOpen();
    },
    get gatewayStatus() {
      return gatewayStatus();
    },
  };
  const routeData = () =>
    props.options.data &&
    areUiSessionKeysEquivalent(props.sessionKey, props.options.data.sessionKey)
      ? props.options.data
      : undefined;
  const retainedRoute = createMemo<SessionChatRouteData | undefined>(
    (previous) => routeData() ?? previous,
  );
  const routeLoadingSkeleton = createMemo<boolean>(
    (previous) => routeData()?.routeLoadingSkeleton ?? previous ?? false,
  );
  const draft = () =>
    active()
      ? routeDraft(props.options.data, props.options.consumedDraftData, props.sessionKey)
      : undefined;
  const dock = createMemo(() => {
    const owner = props.options.context?.assistantDock;
    return owner && projectOwner(owner, (current) => current.pageSession);
  });
  const visit = () => {
    const page = active() && dock()?.read();
    return page && areUiSessionKeysEquivalent(page.paneKey, props.sessionKey) ? page : undefined;
  };
  const creations = createMemo(() => {
    const context = props.options.context;
    return (
      context &&
      projectSource(context.chatSubmissions, {
        read: (owner) => owner,
        subscribe: (owner, notify) => owner.subscribeCreate(notify),
        equality: "revision",
      })
    );
  });
  const pending = () => {
    const context = props.options.context;
    if (!context) {
      return false;
    }
    creations()?.read();
    return (
      routeData()?.creation?.admitted === false ||
      context.chatSubmissions.creationFor(props.sessionKey)?.admitted === false ||
      Boolean(readDeletedSessionStartup(context, props.sessionKey))
    );
  };
  const className = () => [
    "chat-pane-cache__pane",
    {
      "chat-pane-cache__pane--visible": visible(),
      "chat-pane-cache__pane--active": active(),
      "chat-split-view__pane": props.options.splitMode,
    },
  ];
  return (
    <Show
      when={!pending()}
      fallback={
        <PendingSessionCreate
          class={className()}
          aria-hidden={presented() ? "false" : "true"}
          inert={!presented()}
          context={props.options.context}
          sessionKey={props.sessionKey}
          narrow={props.options.narrow}
          mergedChrome={props.options.mergedChrome && active()}
          navDrawerOpen={props.options.navDrawerOpen && active()}
          gatewayStatus={active() ? props.options.gatewayStatus : null}
        />
      }
    >
      <ChatPaneView
        class={className()}
        data-mcp-app-owner-key={JSON.stringify([props.options.ownerKey, props.sessionKey])}
        aria-hidden={presented() ? "false" : "true"}
        inert={!presented()}
        paneId={props.options.pane.id}
        paneLabel={t("chat.splitView.panePosition", {
          column: String(props.options.panePosition.column),
          row: String(props.options.panePosition.row),
          pane: props.options.pane.id,
        })}
        presentationId={JSON.stringify([props.options.pane.id, props.sessionKey])}
        chatMessagesBySession={props.options.chatMessagesBySession}
        sessionSnapshotStore={props.options.sessionSnapshotStore}
        sessionKey={props.sessionKey}
        catalogProfileRelation={retainedRoute()?.catalogProfileRelation}
        agentId={
          props.options.splitMode ? parseAgentSessionKey(props.sessionKey)?.agentId : undefined
        }
        routeLoadingSkeleton={routeLoadingSkeleton()}
        routeResolutionPending={Boolean(retainedRoute()?.sessionResolutionFromCache)}
        presented={presented()}
        visuallyPresented={presented()}
        active={active()}
        draft={draft()}
        workContext={visit()?.source}
        workContextAttachment={visit()?.params.context}
        routeMessageId={active() ? routeData()?.messageId : undefined}
        ownsRouteComposer={active() && routeData() !== undefined}
        focusComposer={props.options.draftFocus.shouldFocusPane(
          active(),
          draft(),
          props.sessionKey,
          props.options.data,
        )}
        dashboardExpanded={retainedRoute()?.dashboardExpanded === true}
        routeFace={retainedRoute()?.face}
        viewport={viewport}
        onboarding={props.options.onboarding}
        onSplitDown={props.options.onSplitDown}
        onSplitRight={props.options.onSplitRight}
        onClosePane={props.options.onClosePane}
        onFocusPane={props.options.onFocusPane}
        onPaneSessionChange={(paneId: string, next: string, options?: PaneSessionChangeOptions) =>
          props.options.onPaneSessionChange(paneId, props.sessionKey, next, options)
        }
        onSessionDeleted={props.options.onSessionDeleted}
        onFaceChange={props.options.onFaceChange}
      />
    </Show>
  );
}

function ChatPagePaneCell(props: { options: ChatPagePaneRenderOptions }) {
  return (
    <div
      class={[
        "chat-split-view__cell",
        {
          "chat-split-view__cell--active": props.options.splitMode && props.options.active,
          "chat-split-view__cell--narrow-hidden": props.options.narrow && !props.options.active,
        },
      ]}
      aria-current={props.options.splitMode && props.options.active ? "true" : undefined}
      style={{ flex: `${props.options.narrow ? 1 : props.options.weight} 1 0` }}
      onPointerDown={() => props.options.onFocusPane(props.options.pane.id)}
      onFocusIn={() => props.options.onFocusPane(props.options.pane.id)}
    >
      <div class="chat-pane-cache">
        <Show when={props.options.unbound}>
          <div
            ref={[elementRef(registerUnboundPane)]}
            class="chat-split-view__unbound"
            data-unbound-pane-id={props.options.pane.id}
            tabindex={0}
            role="region"
            aria-label={t("chat.splitView.chooseConversation")}
          >
            <strong>{t("chat.splitView.chooseConversation")}</strong>
            <p>{t("chat.splitView.missingOwner")}</p>
            <Show when={props.options.onClosePane}>
              <button
                class="btn"
                onClick={() => props.options.onClosePane?.(props.options.pane.id)}
              >
                {t("chat.splitView.closePane")}
              </button>
            </Show>
          </div>
        </Show>
        <For each={props.options.sessionSlots} keyed={false}>
          {(session) => (
            <For each={session() !== undefined && !props.options.unbound ? [session()!] : []}>
              {(sessionKey) => <ChatPageSession options={props.options} sessionKey={sessionKey} />}
            </For>
          )}
        </For>
      </div>
    </div>
  );
}

function SplitDivider(props: {
  orientation: "horizontal" | "vertical";
  ratio: number;
  onResize: (ratio: number) => void;
  onResizeEnd: () => void;
}): SolidJSX.Element {
  return (
    <resizable-divider
      prop:orientation={props.orientation}
      prop:splitRatio={props.ratio}
      prop:minRatio={0.15}
      prop:maxRatio={0.85}
      prop:label={t("nav.resize")}
      onResize={(event) => props.onResize(event.detail.splitRatio)}
      onResize-end={() => props.onResizeEnd()}
    />
  );
}

function SplitLayout(props: { snapshot: ChatPageSnapshot }) {
  const layout = () => props.snapshot.layout;
  const options = () => props.snapshot.options;
  return (
    <div
      class={[
        "chat-split-view",
        {
          "chat-split-view--narrow": options().pane.narrow,
          "chat-split-view--active-cell":
            options().pane.splitMode &&
            options().pane.presented &&
            findPane(layout(), layout().activePaneId) !== null,
        },
      ]}
    >
      <For each={props.snapshot.columns} keyed={(column) => column.id}>
        {(column, columnIndex) => (
          <>
            <div
              class={[
                "chat-split-view__column",
                {
                  "chat-split-view__column--narrow-hidden":
                    options().pane.narrow && !column().holdsActivePane,
                },
              ]}
              style={{ flex: `${options().pane.narrow ? 1 : column().weight} 1 0` }}
            >
              <For each={column().cells} keyed={(cell) => cell.options.pane.id}>
                {(cell, paneIndex) => (
                  <>
                    <ChatPagePaneCell options={cell().options} />
                    <Show when={!options().pane.narrow && cell().dividerRatio !== undefined}>
                      <SplitDivider
                        orientation="horizontal"
                        ratio={cell().dividerRatio ?? 0}
                        onResize={(ratio) =>
                          options().onResizePanes(column().id, paneIndex(), ratio)
                        }
                        onResizeEnd={() => options().onResizeEnd()}
                      />
                    </Show>
                  </>
                )}
              </For>
            </div>
            <Show when={!options().pane.narrow && column().dividerRatio !== undefined}>
              <SplitDivider
                orientation="vertical"
                ratio={column().dividerRatio ?? 0}
                onResize={(ratio) => options().onResizeColumns(columnIndex(), ratio)}
                onResizeEnd={() => options().onResizeEnd()}
              />
            </Show>
          </>
        )}
      </For>
    </div>
  );
}

export function ChatPageBody(props: {
  snapshot: ChatPageSnapshot | null;
  indicator: DropIndicator | null;
}) {
  let container!: HTMLDivElement;
  return (
    <Show when={props.snapshot}>
      {(snapshot) => (
        <div class="chat-split-view__drop-container" ref={(element) => (container = element)}>
          <SplitLayout snapshot={snapshot()} />
          <Show when={props.indicator}>
            {(indicator) => (
              <Loading>
                <ChatDropPreview indicator={indicator()} container={container} />
              </Loading>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}

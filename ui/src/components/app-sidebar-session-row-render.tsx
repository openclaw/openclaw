import { dynamic, type JSX } from "@solidjs/web";
import {
  createMemo,
  createProjection,
  createSignal,
  Errored,
  lazy,
  Loading,
  For,
  onSettled,
  Show,
  useContext,
} from "solid-js";
import { normalizeSessionColorValue } from "../../../packages/gateway-protocol/src/session-agent-status.js";
import { formatUiError } from "../lib/format-error.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { shouldHandleNavigationClick } from "../lib/navigation-click.ts";
import { t } from "../lib/reactive/i18n.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { writeSessionDragData } from "../lib/sessions/drag.ts";
import {
  canArchiveSessionRow,
  canToggleSessionPin,
  resolveUiConfiguredMainKey,
} from "../lib/sessions/session-key.ts";
import { renderHoverMarquee } from "../lib/solid/hover-marquee.tsx";
import { trackSidebarRouteSelection } from "./app-sidebar-route-selection.ts";
import type {
  CatalogBackingSessionDisplay,
  CatalogRowControls,
} from "./app-sidebar-session-catalogs.ts";
import { renderSidebarSessionIndicators } from "./app-sidebar-session-indicators.tsx";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { canWriteSidebarGroups, visibleSessionChildren } from "./app-sidebar-session-types.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { countUnreadChildSessions } from "./session-leading-indicator.ts";
import {
  resolveSidebarSessionSubtitle,
  sidebarSessionRowSubtitleParams,
} from "./session-row-subtitle.ts";
import { sameSidebarPresentation } from "./sidebar-projection-cache.ts";
import { SidebarRenameScope, orderWhileRenaming } from "./sidebar-rename-order.ts";
import type { createSidebarSessionWindow } from "./sidebar-session-window.tsx";
import { Icon } from "./solid/icon.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import "./tooltip.ts";
import { SidebarSessionSubtitle } from "./solid/session-presentation.tsx";

const SidebarSessionRename = lazy(() => import("./sidebar-session-rename.tsx"));

type RecentSessionParams = {
  host: SessionListHost;
  session: SidebarRecentSession;
  display?: CatalogBackingSessionDisplay;
  pinReorder?: boolean;
  listItem?: boolean;
  icon?: JSX.Element;
};
function renderRecentSession(params: RecentSessionParams) {
  return (
    <Show when={params.session.key} keyed>
      {(_key) => renderRecentSessionRow(params)}
    </Show>
  );
}
function renderRecentSessionRow(params: RecentSessionParams) {
  const view = createProjection(() => params.session);
  const session = () => view;
  const actionSession = () => params.session;
  const host = createMemo(() => params.host),
    display = createMemo(() => params.display),
    listItem = createMemo(() => params.listItem ?? true),
    icon = createMemo(() => params.icon);
  const personallyPinned = createMemo(() =>
    host().sessionOrganizer.isPersonalSessionPin(session().key),
  );
  const pinDrop = createMemo(() => {
    const target = host().sessionOrganizer.sidebarZoneDropTarget;
    return params.pinReorder && target?.entry === `session:${session().key}`
      ? target.position
      : undefined;
  });
  const archiveTarget = createMemo(
    () => ({
      key: session().key,
      archived: session().archived,
      sharingRole: session().sharingRole,
    }),
    { equals: sameSidebarPresentation },
  );
  const archiveAccess = createMemo(() =>
    host().readSessionMutationAccess({
      method: "sessions.patch",
      params: {
        key: archiveTarget().key,
        archived: !archiveTarget().archived,
      },
      sessionScope: true,
      session: archiveTarget(),
    }),
  );
  const archiveAllowed = createMemo(
    () =>
      session().archived ||
      canArchiveSessionRow(
        session(),
        resolveUiConfiguredMainKey({
          agentsList: host().sessionDataContext?.agents.state.agentsList,
          hello: host().sessionDataContext?.gateway.snapshot.hello,
        }),
      ),
  );
  const archiving = createMemo(
    () => host().sessionDataContext?.sessions.archiveVisibility(session().key) === "pending",
  );
  const team = createMemo(() => host().sidebarAgentsMode === "roster");
  const attentionKind = createMemo(
    () => (team() ? (session().ownAttention ?? session().attention) : session().attention).kind,
  );
  const label = createMemo(() => session().label);
  const subtitleInput = createMemo(
    () => {
      const snapshot = session().snapshot ? session().snapshotSubtitle : undefined;
      const input = snapshot ? null : sidebarSessionRowSubtitleParams(host(), session(), display());
      return {
        input,
        value: snapshot ?? (input ? host().sessionProjection.heldSubtitle(input) : undefined),
      };
    },
    { equals: sameSidebarPresentation },
  );
  const subtitleState = createMemo(() => {
    const { input, value } = subtitleInput();
    return (
      value ??
      (input ? resolveSidebarSessionSubtitle(input) : { subtitle: undefined, narration: undefined })
    );
  });
  const subtitle = createMemo(() => subtitleState().subtitle),
    narration = createMemo(() => subtitleState().narration),
    toolName = createMemo(() => subtitleState().toolName);
  const indicators = renderSidebarSessionIndicators(host, session, display, icon);
  const { running, stateId, metaId, pullRequest, childrenExpanded } = indicators;
  const controls: CatalogRowControls = {};
  const openMenuFromEvent: JSX.EventHandler<HTMLDivElement, MouseEvent | KeyboardEvent> = (
    event,
  ) => {
    if (event.target instanceof HTMLInputElement) {
      return;
    }
    handleContextMenuEvent(event, controls.link ?? null, (trigger, x, y) => {
      if (!host().sidebarSnapshot) {
        host().sidebarMenus.openSessionMenu(actionSession(), x, y, trigger);
      }
    });
  };
  const movable = createMemo(() => {
    const row = session();
    return (
      !row.snapshot &&
      !row.archived &&
      !row.incognito &&
      Boolean(row.sessionId) &&
      archiveAllowed() &&
      readSessionMethodAccess(host().sessionDataContext?.gateway.snapshot, {
        method: "sessions.patch",
        params: { key: row.key, sidebarParentKey: row.key },
        sessionScope: true,
        session: row,
      }).allowed
    );
  });
  const rowDrag = (event: DragEvent) => {
    if (params.pinReorder && !host().sessionOrganizer.isDraggingChildSession) {
      host().sessionOrganizer.sectionDrag(event, "pinned", undefined, false, session().key);
    } else {
      host().sessionOrganizer.dragOverSession(event, actionSession(), movable());
    }
  };
  const archiveLabel = createMemo(() => {
    const sessionValue = session();
    return t(sessionValue.archived ? "sessionsView.restoreSession" : "sessionsView.archiveSession");
  });
  const menuOpen = createMemo(() => host().sidebarMenus.sessionMenu?.session.key === session().key);
  const highlighted = createMemo(() => host().routeFlags[session().key]?.highlighted === true);
  const color = createMemo(() => normalizeSessionColorValue(session().color ?? ""));
  const archived = createMemo(() => session().archived === true);
  const pinnable = createMemo(() => session().pinnable);
  const childCount = createMemo(() => {
    const row = session();
    return row.childLoadParentKeys?.length
      ? (row.snapshot?.childCount ?? row.childSessionKeys.length)
      : 0;
  });
  const unreadChildren = createMemo(() =>
    childrenExpanded() ? 0 : countUnreadChildSessions(session()),
  );
  const rowDraggable = createMemo(() => pinnable() || movable() || canWriteSidebarGroups(host()));
  const marqueeLabelTemplate = () =>
    renderHoverMarquee(
      <>
        {indicators.originIndicators}
        {label()}
      </>,
      "sidebar-recent-session__name",
    );
  const marqueeLabel = createMemo(() =>
    display() ? (
      <Show
        when={JSON.stringify([
          label(),
          session().archived === true,
          session().forkSource !== undefined,
          pullRequest(),
        ])}
        keyed
      >
        {(_identity) => <>{marqueeLabelTemplate()}</>}
      </Show>
    ) : (
      marqueeLabelTemplate()
    ),
  );
  const [rename, setRename] = createSignal<SidebarRecentSession | null>(null);
  const Link = dynamic(() => (rename() ? "div" : "a"));
  const cancelRename = () => setRename(null);
  let rowElement: HTMLDivElement;
  let previousFocus: Element | null;
  onSettled(() => {
    host().sessionOrganizer.restorePromotionFocus?.(session(), controls);
    return display()?.rowRef?.(rowElement, controls, previousFocus);
  });
  const row = (
    <div
      ref={(element) => {
        rowElement = element;
        previousFocus = document.activeElement;
      }}
      class={[
        "sidebar-recent-session session-row-host",
        pinDrop() ? `reorder-drop-${pinDrop()}` : undefined,
        {
          "sidebar-recent-session--team": team(),
          "sidebar-recent-session--colored": Boolean(color()),
          "sidebar-recent-session--child": session().isChild,
          "sidebar-recent-session--nest":
            host().sessionOrganizer.parentDropTarget === session().key,
          "sidebar-recent-session--single-line":
            team() || (!subtitle() && !session().channelPresentation),
          "sidebar-session--archived": session().archived,
          "sidebar-recent-session--active": highlighted(),
          "sidebar-recent-session--selected": host().selectedSessionKeys.has(session().key),
          "session-row-host--pinned": personallyPinned(),
          "session-row-host--running": running(),
          "session-row-host--draft": session().visibility === "draft",
          "session-row-host--draft-owner":
            session().visibility === "draft" && session().draftOwnedBySelf,
          "session-row-host--draft-other":
            session().visibility === "draft" && !session().draftOwnedBySelf,
          "sidebar-recent-session--attention-danger": attentionKind() === "error",
          "sidebar-recent-session--attention-amber": !["error", "none", "question"].includes(
            attentionKind(),
          ),
          "reorder-dragging": host().sessionOrganizer.draggingSessionKey === session().key,
          "sidebar-recent-session--naming": session().titlePending,
          "sidebar-recent-session--menu-open": menuOpen(),
        },
      ]}
      style={{ "--session-color": color() ? `var(--session-color-${color()})` : undefined }}
      data-session-key={session().key}
      data-catalog-session-key={display()?.catalogIdentityKey ?? undefined}
      role={listItem() ? "listitem" : undefined}
      draggable={rowDraggable() && !rename() ? "true" : "false"}
      onDragStart={(event: DragEvent) => {
        if (!rowDraggable() || rename()) {
          event.preventDefault();
          return;
        }
        if (event.dataTransfer) {
          writeSessionDragData(event.dataTransfer, session().key, label());
          host().sessionOrganizer.startSessionDrag(actionSession(), params.pinReorder);
        }
      }}
      onDragEnd={() => host().sessionOrganizer.finishSessionDrag()}
      onDragOver={rowDrag}
      onDragLeave={(event: DragEvent) => {
        host().sessionOrganizer.leaveSession(event, session().key);
        if (params.pinReorder) {
          host().sessionOrganizer.handleSidebarZoneDragLeave(event);
        }
      }}
      onDrop={rowDrag}
      onContextMenu={openMenuFromEvent}
      onKeyDown={openMenuFromEvent}
    >
      <Link
        ref={(element: HTMLElement) => (controls.link = element)}
        href={rename() ? undefined : host().sidebarSessionHref(session())}
        class="sidebar-recent-session__link"
        draggable="false"
        aria-current={highlighted() ? "page" : undefined}
        aria-describedby={[stateId(), metaId()].filter(Boolean).join(" ") || undefined}
        aria-busy={session().titlePending ? "true" : undefined}
        onClick={(event: MouseEvent) => {
          if (!rename()) {
            host().handleSessionRowClick(event, actionSession());
          }
        }}
      >
        {indicators.persistentIndicator}
        <span class="sidebar-recent-session__text">
          <span
            class="sidebar-recent-session__title-row"
            onDblClick={(event: MouseEvent) => {
              if (
                !rename() &&
                !host().sidebarSnapshot &&
                !session().snapshot &&
                shouldHandleNavigationClick(event)
              ) {
                event.preventDefault();
                setRename({ ...actionSession() });
              }
            }}
          >
            <Show when={session().titlePending && !rename()}>
              <span class="sidebar-recent-session__title-skeleton" aria-hidden="true" />
            </Show>
            <Show when={rename()} fallback={marqueeLabel()}>
              {(target) => (
                <Loading>
                  <Errored
                    fallback={(error) => (
                      <InlineAlert tone="danger" onDismiss={cancelRename}>
                        {formatUiError(error())}
                      </InlineAlert>
                    )}
                  >
                    <SidebarSessionRename
                      host={host()}
                      session={target()}
                      currentSession={actionSession()}
                      onClose={cancelRename}
                    />
                  </Errored>
                </Loading>
              )}
            </Show>
          </span>
          <span class="sidebar-recent-session__details">
            <Show when={session().channelPresentation}>
              {(channel) => (
                <span class="sidebar-recent-session__channel">
                  <span class="sr-only">
                    {t("sessionHovercard.linkedChannel", {
                      channel: channel().channelLabel,
                    })}
                  </span>
                  <span aria-hidden="true">{channel().channelLabel}</span>
                </span>
              )}
            </Show>
            {team() ? undefined : (
              <SidebarSessionSubtitle
                subtitle={subtitle()}
                narration={narration()}
                toolName={toolName()}
              />
            )}
            {indicators.content}
          </span>
        </span>
      </Link>
      <Show when={childCount() > 0}>
        <button
          class="sidebar-child-session-toggle"
          type="button"
          ref={(element) => (controls.children = element)}
          disabled={Boolean(session().snapshot)}
          data-child-session-toggle={session().key}
          aria-expanded={childrenExpanded() ? "true" : "false"}
          aria-busy={childrenExpanded() && session().loadingChildren ? "true" : undefined}
          aria-label={t(
            childrenExpanded()
              ? "sessionsView.hideChildSessions"
              : unreadChildren() > 0
                ? "sessionsView.showChildSessionsWithUnread"
                : "sessionsView.showChildSessions",
            {
              count: String(childCount()),
              session: label(),
              unread: String(unreadChildren()),
            },
          )}
          onClick={() => host().toggleSessionChildren(actionSession())}
        >
          <span class="sidebar-child-session-toggle__icon" aria-hidden="true">
            <Icon name={childrenExpanded() ? "chevronDown" : "chevronRight"} />
          </span>
          <span class="sidebar-child-session-toggle__count">
            {childCount()}
            <Show when={unreadChildren() > 0}>
              <span
                class="session-unread-dot sidebar-child-session-toggle__unread"
                aria-hidden="true"
              />
            </Show>
          </span>
        </button>
      </Show>
      <span class="sidebar-recent-session__aside session-row-aside">
        <span class="session-row-actions">
          {}
          <Show when={session().snapshot ? session().snapshot?.pinnable !== false : pinnable()}>
            <button
              class="session-action session-action--pin"
              ref={(element) => (controls.pin = element)}
              data-sidebar-session-pin="true"
              type="button"
              aria-label={t(
                personallyPinned() ? "sessionsView.unpinSession" : "sessionsView.pinSession",
              )}
              disabled={!canToggleSessionPin(session())}
              onClick={() => host().sessionOrganizer.setPersonalSessionPin(actionSession().key)}
            >
              <Icon name="pin" />
            </button>
          </Show>
          <button
            class="session-action"
            ref={(element) => (controls.archive = element)}
            data-sidebar-session-archive="true"
            type="button"
            title={(() => {
              const access = archiveAccess();
              return access.allowed ? archiveLabel() : access.reason;
            })()}
            aria-label={`${archiveLabel()}: ${label()}`}
            disabled={!archiveAccess().allowed || !archiveAllowed() || archiving()}
            onClick={(event: MouseEvent) => {
              event.stopPropagation();
              const target = actionSession();
              if (target.archived) {
                void host().sessionOrganizer.patchSession(
                  target,
                  {
                    archived: false,
                  },
                  {
                    sessionScope: true,
                  },
                );
              } else {
                void host().sessionOrganizer.archiveSessionWithUndo(target, rowElement);
              }
            }}
          >
            <Icon name={archived() ? "archiveRestore" : "archive"} />
          </button>
          <button
            class="session-action session-action--touch-menu"
            ref={(element) => (controls.menu = element)}
            data-sidebar-session-menu="true"
            disabled={Boolean(host().sidebarSnapshot)}
            type="button"
            aria-label={`${t("chat.sidebar.openSessionMenu")}: ${label()}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen() ? "true" : "false"}
            onClick={(event) => {
              event.stopPropagation();
              host().toggleSessionMenu(actionSession(), event.currentTarget);
            }}
          >
            <Icon name="moreHorizontal" />
          </button>
        </span>
      </span>
    </div>
  );
  return row;
}
export function renderChildSessionLoadError(
  host: () => SessionListHost,
  parentKey: string,
  sessionLabel?: string,
) {
  const error = createMemo(() => host().sessionData.childSessionErrorsByParent.get(parentKey));
  return (
    <Show when={error()}>
      <InlineAlert
        tone="danger"
        class="sidebar-session-error"
        data-child-session-error={parentKey}
        action={
          <button
            class="sidebar-session-tree__show-more"
            type="button"
            data-retry-child-sessions={parentKey}
            aria-label={sessionLabel ? `${t("common.retry")}: ${sessionLabel}` : undefined}
            onClick={() => host().sessionData.retryChildSessions(parentKey)}
          >
            {t("common.retry")}
          </button>
        }
      >
        {error()}
      </InlineAlert>
    </Show>
  );
}
export function renderSessionTree(params: {
  host: SessionListHost;
  session: SidebarRecentSession;
  display?: CatalogBackingSessionDisplay;
  pinReorder?: boolean;
  listItem?: boolean;
  icon?: JSX.Element;
  /** Membership reads recorded on the branch root, for nested rows that own one. */
  branchInvolvementKeys?: readonly string[];
  listPosition?: { index: number; count: number };
  window?: Pick<ReturnType<typeof createSidebarSessionWindow>, "rowRef" | "spaceBefore" | "focus">;
}): JSX.Element {
  const host = createMemo(() => params.host),
    session = createMemo(() => params.session, {
      equals: false,
    }),
    listItem = createMemo(() => params.listItem ?? true),
    icon = createMemo(() => params.icon);
  const expanded = createMemo(() => host().isSessionChildrenExpanded(session()));
  const renameScope = useContext(SidebarRenameScope);
  const visibleChildren = createMemo((previous: readonly SidebarRecentSession[] | undefined) =>
    orderWhileRenaming(
      visibleSessionChildren({
        session: session(),
        fullyShown: host().isSessionChildrenFullyShown(session().key),
        route: () => trackSidebarRouteSelection(host()),
      }),
      previous,
      renameScope?.editing,
    ),
  );
  // Involvement failures surface on the nearest rendered row; a visible child owns its own.
  const branchLoadKeys = createMemo(() => {
    const rendered = new Set<string>();
    const visit = (rows: readonly SidebarRecentSession[]) =>
      rows.forEach((child) => {
        rendered.add(child.key);
        visit(child.children);
      });
    visit(session().children);
    return [
      ...new Set([
        ...(session().childLoadParentKeys?.length
          ? session().childLoadParentKeys!
          : [session().key]),
        ...(session().involvementParentKeys ?? []).filter((key) => !rendered.has(key)),
      ]),
    ];
  });
  const involvementKeys = createMemo(
    () => session().involvementParentKeys ?? params.branchInvolvementKeys ?? [],
  );
  // Without a disclosure, only a failed membership read can be hiding a visible child.
  const collapsedLoadKeys = createMemo(() =>
    session().involvementParentKeys
      ? involvementKeys()
      : involvementKeys().filter((key) => key === session().key),
  );
  return (
    <div
      ref={params.window?.rowRef(() => session().key)}
      class="sidebar-session-tree"
      data-session-tree={session().key}
      data-session-window-key={params.window ? session().key : undefined}
      style={{ "margin-block-start": params.window?.spaceBefore(session().key) }}
      onFocusIn={() => params.window?.focus(session().key)}
      role={listItem() ? "listitem" : undefined}
      aria-posinset={params.listPosition ? params.listPosition.index + 1 : undefined}
      aria-setsize={params.listPosition?.count}
    >
      <RecentSession
        host={host()}
        session={session()}
        pinReorder={params.pinReorder}
        display={params.display}
        listItem={false}
        icon={icon()}
      />
      {expanded() ? (
        <div class="sidebar-session-tree__children">
          {visibleChildren().length > 0 ? (
            <div
              class="sidebar-session-tree__list"
              role={listItem() ? "list" : undefined}
              aria-label={listItem() ? t("sessionsView.childSessions") : undefined}
            >
              <For each={visibleChildren()} keyed={(child) => child.key}>
                {(child) => (
                  <SessionTree
                    host={host()}
                    session={child()}
                    listItem={listItem()}
                    branchInvolvementKeys={involvementKeys()}
                  />
                )}
              </For>
            </div>
          ) : undefined}
          {visibleChildren().length < session().children.length ? (
            <button
              class="sidebar-session-tree__show-more"
              type="button"
              data-show-more-children={session().key}
              aria-label={t("chat.selectors.loadMoreSessions")}
              onClick={() => host().showMoreChildren(session().key)}
            >
              {t("chat.selectors.loadMoreSessions")}
            </button>
          ) : undefined}
          <For each={branchLoadKeys()}>
            {(key) => renderChildSessionLoadError(host, key, session().label)}
          </For>
        </div>
      ) : undefined}
      <Show when={!expanded() && session().childSessionKeys.length === 0}>
        <For each={collapsedLoadKeys()}>
          {(key) => renderChildSessionLoadError(host, key, session().label)}
        </For>
      </Show>
    </div>
  );
}
const RecentSession = renderRecentSession;
const SessionTree = renderSessionTree;

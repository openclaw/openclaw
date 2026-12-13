import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, lazy, Loading, Show, onSettled } from "solid-js";
import {
  isPluginsHubRoute,
  isRailSectionPin,
  SIDEBAR_NAV_ROUTES,
  sidebarSectionForRoute,
  parseSidebarEntry,
  titleForRoute,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
import { isSessionRouteId } from "../app-route-paths.ts";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { beginNativeWindowDragFromTopInset } from "../app/native-window-drag.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { projectOnlinePresenceViewers, presenceViewerLabel } from "../lib/presence-users.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { elementRef } from "../lib/reactive/element-ref.ts";
import { t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { forgetSectionLocation } from "../lib/section-navigation.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import { navigationItemCurrent } from "../plugins/navigation-sections.ts";
import { isSidebarRouteActive } from "./app-sidebar-nav-menus.tsx";
import { SidebarPagesMenu, sidebarNavigationClick } from "./app-sidebar-pages.tsx";
import {
  sidebarCollapsedByChoice,
  renderSidebarAgentCard,
  renderAppSidebarFooterBar,
  renderAppSidebarPluginEntry,
  sidebarNavigationDestinations,
  type AppSidebarRenderHost,
} from "./app-sidebar-render.tsx";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { personActivityLink, personActivityRouting } from "./person-activity-link.ts";
import { resolveSessionYieldWaitLabel } from "./session-leading-indicator.ts";
import { Icon } from "./solid/icon.tsx";
import { Popover, type PopoverHandle } from "./solid/popover.tsx";
import { SessionOwnerAvatar } from "./solid/session-owner-chip.tsx";
import {
  SessionGlyph,
  SessionIcon,
  SessionMessageWaitIcon,
  renderSessionUnreadBadge,
} from "./solid/session-presentation.tsx";

// Portal pin links load with the first portal pin, off the boot path.
const PortalPinLink = lazy(() => import("./app-sidebar-portal-entry.tsx"), {
  export: "PortalPinLink",
});

type SidebarZone = ReturnType<AppSidebarRenderHost["reconciledSidebarZone"]>;
type RailPinTouchPress = {
  pointerId: number;
  x: number;
  y: number;
  timer?: ReturnType<typeof setTimeout>;
  opened: boolean;
};

const PEEK_DELAY_MS = 300;

/**
 * With the sidebar closed, resting the pointer on a rail item that has a section shows that
 * section's sidebar floating beside the rail without changing the page. Leaving the sidebar
 * or choosing a link in it puts the previous view back; opening the sidebar keeps the section.
 */
function attachRailPeek(host: AppSidebarRenderHost, rail: HTMLElement): () => void {
  // The rail is not attached yet when its ref runs; bind the sidebar on first hover.
  let sidebar: Element | null = null;
  const removeListeners: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: AppSidebarRenderHost["navigationView"] | undefined;
  const end = (restore: boolean) => {
    clearTimeout(timer);
    if (previous === undefined) {
      return;
    }
    sidebar?.removeAttribute("data-peek");
    if (restore) {
      host.navigationView = previous;
    }
    previous = undefined;
    host.invalidate();
  };
  const sectionAt = (target: EventTarget | null) => {
    const item =
      target instanceof Element
        ? target.closest("[data-navigation-view], [data-sidebar-entry]")
        : null;
    const view = item?.getAttribute("data-navigation-view");
    if (view === "sessions" || view === "online") {
      return view;
    }
    const entry = parseSidebarEntry(item?.getAttribute("data-sidebar-entry"));
    const section = entry?.type === "route" ? sidebarSectionForRoute(entry.route) : undefined;
    // With the sidebar collapsed, Portals keeps its chooser on the page.
    return section === "portals" ? undefined : section;
  };
  const over = (event: PointerEvent) => {
    if (!sidebar) {
      sidebar = rail.closest("openclaw-app-sidebar");
      if (sidebar) {
        removeListeners.push(
          listen(sidebar, "pointerleave", leave),
          listen(sidebar, "click", click),
        );
      }
    }
    clearTimeout(timer);
    const section = sectionAt(event.target);
    if (
      !section ||
      event.pointerType === "touch" ||
      !host.navigationCollapsed ||
      host.onExitSettings ||
      isMobileNavLayout()
    ) {
      return;
    }
    const show = () => {
      previous ??= host.navigationView;
      host.navigationView = section;
      sidebar?.setAttribute("data-peek", "");
      host.invalidate();
    };
    // Moving between section items while peeking switches at once.
    if (previous === undefined) {
      timer = setTimeout(show, PEEK_DELAY_MS);
    } else {
      show();
    }
  };
  function leave() {
    end(true);
  }
  function click(event: Event) {
    if (previous === undefined) {
      clearTimeout(timer);
    } else if (!host.navigationCollapsed) {
      end(false);
    } else if (
      event.composedPath().some((target) => target instanceof Element && target.matches("a[href]"))
    ) {
      end(true);
    }
  }
  removeListeners.push(listen(rail, "pointerover", over));
  return () => {
    clearTimeout(timer);
    for (const remove of removeListeners) {
      remove();
    }
  };
}

export function renderSidebarRail(host: AppSidebarRenderHost): JSX.Element {
  // An explicit section choice reopens a collapsed sidebar. Choosing Automations again
  // clears its remembered page before navigation.
  function revealDestination(entry: SidebarZoneEntry | null) {
    if (host.onExitSettings) {
      return;
    }
    const section = entry?.type === "route" ? sidebarSectionForRoute(entry.route) : undefined;
    if (!section) {
      return;
    }
    if (host.navigationView === section && section === "automations") {
      forgetSectionLocation(section);
    }
    if (!isMobileNavLayout() && sidebarCollapsedByChoice(host)) {
      host.onToggleSidebar?.();
    }
  }

  const zone = createMemo(() => host.reconciledSidebarZone());
  const pins = createMemo(() =>
    zone().sidebarEntries.filter((entry) => !entry.startsWith("session:")),
  );
  // Saved order is kept; the rail shows native sections first, then everything else.
  const sectionPins = createMemo(() => pins().filter(isRailSectionPin));
  const otherPins = createMemo(() => pins().filter((entry) => !isRailSectionPin(entry)));
  // The agent avatar above only switches agents; Sessions below it opens the session list, and
  // "more" below the sections opens a page menu. A page that brings its own sidebar list, like
  // Systems, is not the Sessions list.
  const viewPressed = (view: "sessions" | "online") =>
    host.navigationVisible &&
    !host.onExitSettings &&
    !host.navigationCollapsed &&
    host.navigationView === view &&
    (view !== "sessions" || !host.contextualSidebar);
  // Focus returns to the open view's button, and shell chrome anchors to it.
  const registerView = (view: "sessions" | "online") =>
    elementRef((element: HTMLButtonElement) => {
      host.navigationViewElements.set(view, element);
      return () => {
        if (host.navigationViewElements.get(view) === element) {
          host.navigationViewElements.delete(view);
        }
      };
    });
  const viewButton = (view: "sessions" | "online") => {
    const sessions = view === "sessions";
    const title = () => (sessions ? titleForRoute("sessions") : t("presence.peopleTitle"));
    const open = () => {
      const mobile = isMobileNavLayout();
      let returnToSession = false;
      if (sessions) {
        const state = host.router?.getState();
        const pending = state?.pendingMatches[0];
        const route = (pending ?? state?.matches[0])?.routeId ?? host.activeRouteId;
        returnToSession = !mobile && !isSessionRouteId(route);
        if (viewPressed(view) && !(pending && returnToSession)) {
          return;
        }
      }
      host.navigationView = view;
      if (host.onExitSettings) {
        host.onExitSettings();
      } else if (!mobile && sidebarCollapsedByChoice(host)) {
        host.onToggleSidebar?.();
      }
      if (!sessions && !mobile) {
        host.onNavigate?.("activity");
      } else if (returnToSession && !host.onExitSettings) {
        if (host.sessionKey) {
          host.selectSession(host.sessionKey);
        } else {
          host.onNavigate?.("chat");
        }
      }
      host.invalidate();
    };
    return (
      <openclaw-tooltip prop:content={title()}>
        <button
          ref={registerView(view)}
          type="button"
          class="sidebar-rail__button"
          data-navigation-view={view}
          aria-label={title()}
          aria-pressed={viewPressed(view) ? "true" : "false"}
          onClick={open}
        >
          <Icon name={sessions ? "sessions" : "users"} filled={viewPressed(view)} />
        </button>
      </openclaw-tooltip>
    );
  };
  let pagesMenu: PopoverHandle | undefined;
  let moreButton: HTMLButtonElement | undefined;
  const [pagesMenuOpen, setPagesMenuOpen] = createSignal(false);
  // Boards share one route but not one address, so the rail follows the router and the plugins.
  const app = useApplication();
  const [opened, setOpened] = createSignal(0);
  onSettled(() => {
    const changed = () => setOpened((value) => value + 1);
    const stops = [app?.router.subscribe(changed), app?.plugins.subscribe(changed)];
    return () => stops.forEach((stop) => stop?.());
  });
  const destinations = createMemo(() => {
    opened();
    return sidebarNavigationDestinations(host);
  });
  const current = (key: string, section: boolean) => {
    if (key.startsWith("portal:")) {
      opened();
      // A pinned portal is current while the Portals page shows it, expanded or in the list.
      return (
        host.activeRouteId === "portals" &&
        new URLSearchParams(window.location.search).get("portal") === key.slice(7)
      );
    }
    const items = destinations();
    const item = items.find((candidate) => candidate.key === key);
    return item
      ? navigationItemCurrent(items, item, window.location, section)
      : host.activeRouteId === "plugin" && host.activePluginTabId === key;
  };
  // "More" marks where you are when the open page lives in its menu and no rail item marks it,
  // read by the rule each item marks itself with.
  const moreHoldsPage = createMemo(() => {
    opened();
    const route = host.activeRouteId;
    const pluginPage = host.activePluginTabId;
    const menuRoute = route && isPluginsHubRoute(route) ? "plugins" : route;
    const inMenu =
      Boolean(pluginPage) ||
      (menuRoute !== "sessions" && SIDEBAR_NAV_ROUTES.some((entry) => entry === menuRoute));
    if (!inMenu) {
      return false;
    }
    return !pins().some((key) => {
      const entry = parseSidebarEntry(key);
      if (entry?.type === "route") {
        return isSidebarRouteActive(route, entry.route);
      }
      if (entry?.type === "portal") {
        return current(key, false);
      }
      if (entry?.type !== "plugin") {
        return false;
      }
      return current(entry.key, true);
    });
  });
  // A section's pin stands for its open children unless the open child is pinned itself:
  // the most specific pin marks where you are.
  const openChildren = createMemo(() => {
    const items = destinations();
    return items.filter(
      (item) =>
        item.parentKey &&
        pins().includes(`plugin:${item.key}`) &&
        navigationItemCurrent(items, item, window.location, false),
    );
  });
  const standsForSection = (key: string) =>
    !openChildren().some((child) => child.parentKey === key);
  const renderPin = (key: string) => renderRailPin(host, key, zone, standsForSection, current);
  return [
    <nav
      ref={elementRef((element: HTMLElement) => attachRailPeek(host, element))}
      class="sidebar-rail"
      aria-label={t("nav.pages")}
      data-tooltip-placement="right"
      onMouseDown={beginNativeWindowDragFromTopInset}
    >
      {renderSidebarAgentCard(host)}
      <div class="sidebar-rail__views">
        {viewButton("sessions")}
        {viewButton("online")}
      </div>
      <div
        class={[
          "sidebar-rail__pins",
          { "sidebar-rail__pins--drag-active": host.sessionOrganizer.sidebarZoneDragActive },
        ]}
        aria-label={t("nav.customize")}
        // Capture runs before the pin's own link navigates.
        ref={sidebarNavigationClick(
          "a[href], button:not([disabled], [data-navigation-view])",
          revealDestination,
        )}
        onDragOver={(event) => host.sessionOrganizer.handleSidebarZoneDragOver(event)}
        onDragLeave={(event) => host.sessionOrganizer.handleSidebarZoneDragLeave(event)}
        onDrop={(event) => host.sessionOrganizer.handleSidebarZoneDrop(event)}
      >
        <For each={sectionPins()}>{renderPin}</For>
        <openclaw-tooltip prop:content={t("nav.pages")}>
          <button
            ref={(element) => (moreButton = element)}
            type="button"
            class={[
              "sidebar-rail__button sidebar-rail__more",
              // Pressed while its menu is open, or while the page shown lives in it.
              { "nav-item--active": pagesMenuOpen() || moreHoldsPage() },
            ]}
            data-rail-more=""
            aria-label={t("nav.pages")}
            aria-haspopup="dialog"
            aria-controls="sidebar-pages-menu"
            aria-expanded={pagesMenuOpen() ? "true" : "false"}
            onClick={() => (pagesMenuOpen() ? pagesMenu?.hide() : pagesMenu?.show())}
          >
            <Icon name="moreHorizontal" />
          </button>
        </openclaw-tooltip>
        <Show when={otherPins().length > 0}>
          <span class="sidebar-rail__separator" aria-hidden="true" />
        </Show>
        <For each={otherPins()}>{renderPin}</For>
      </div>
      <div class="sidebar-rail__bottom">{renderAppSidebarFooterBar(host)}</div>
    </nav>,
    // Keep the rows unmounted until opening, but render the available links on the first open.
    <Popover
      id="sidebar-pages-menu"
      label={t("nav.pages")}
      class="sidebar-pages-menu-popover"
      anchor={moreButton}
      placement="right-start"
      lazy
      dismissOutsidePointer
      dismissOutsideFocus
      onOpenChange={setPagesMenuOpen}
      ref={(handle) => (pagesMenu = handle)}
    >
      <Loading>
        <SidebarPagesMenu
          host={host}
          destinations={destinations()}
          openChild={openChildren()[0]}
          current={current}
          onNavigate={(entry) => {
            pagesMenu?.hide();
            revealDestination(entry);
          }}
        />
      </Loading>
    </Popover>,
  ];
}

function renderRailPin(
  host: AppSidebarRenderHost,
  serialized: string,
  zone: () => SidebarZone,
  standsForSection: (key: string) => boolean,
  isCurrent: (key: string, section: boolean) => boolean,
): JSX.Element {
  const entry = parseSidebarEntry(serialized)!;
  const session = () => (entry.type === "session" ? zone().sessionRows.get(entry.key) : undefined);
  const owner = () =>
    entry.type === "person"
      ? host.sessionOwnerOptions.find(
          (candidate) => candidate.type === "human" && candidate.id === entry.profileId,
        )
      : undefined;
  const online = createMemo(() =>
    entry.type === "person"
      ? (
          host.sidebarSnapshot?.onlineUsers ??
          projectOnlinePresenceViewers(host.sessionData.presencePayload)
        ).find(
          (person) => person.identity?.type === "profile" && person.identity.id === entry.profileId,
        )
      : undefined,
  );
  const plugin = () =>
    entry.type === "plugin"
      ? host.pluginNavigation().find((candidate) => candidate.key === entry.key)
      : undefined;
  const tab = () => (entry.type === "plugin" ? zone().pluginTabs.get(entry.key) : undefined);
  const label = () =>
    entry.type === "portal"
      ? entry.key
      : entry.type === "route"
        ? titleForRoute(entry.route)
        : entry.type === "person"
          ? owner()?.label || (online() ? presenceViewerLabel(online()!) : t("nav.owner"))
          : session()?.label ||
            plugin()?.value.label ||
            tab()?.label ||
            t(entry.type === "session" ? "sessionsView.openSession" : "tabs.plugin");
  const person = () =>
    entry.type === "person"
      ? personActivityLink(
          entry.profileId,
          personActivityRouting({
            basePath: host.basePath,
            navigate: (route, options) => host.onNavigate?.(route, options),
          }),
        )
      : null;
  let trigger: HTMLElement | undefined;
  const triggerRef = (element: HTMLAnchorElement) => (trigger = element);
  const content =
    entry.type === "person" ? (
      <a
        ref={triggerRef}
        class="sidebar-rail__button"
        draggable="false"
        href={person()?.href}
        aria-label={label()}
        onClick={(event) => person()?.open(event)}
      >
        <Show
          when={owner()}
          fallback={
            <Show when={online()} fallback={<Icon name="users" />}>
              {(user) => <openclaw-viewer-avatar prop:user={user()} variant="footer" />}
            </Show>
          }
        >
          {(user) => <SessionOwnerAvatar owner={user()} />}
        </Show>
      </a>
    ) : entry.type === "route" ? (
      host.sidebarMenus.renderRoute(entry.route, host, triggerRef, { rail: true })
    ) : entry.type === "portal" ? (
      <Loading>
        <PortalPinLink
          host={host}
          portalKey={entry.key}
          current={isCurrent(serialized, false)}
          triggerRef={triggerRef}
        />
      </Loading>
    ) : entry.type === "plugin" ? (
      renderAppSidebarPluginEntry(
        host,
        entry.key,
        tab,
        () => standsForSection(entry.key),
        isCurrent,
        triggerRef,
      )
    ) : (
      <Show when={session()}>
        {(row) => (
          <a
            ref={triggerRef}
            class="sidebar-rail__button"
            draggable="false"
            href={host.sidebarSessionHref(row())}
            aria-label={label()}
            aria-current={row().active ? "page" : undefined}
            onClick={(event) =>
              handleNavigationClick(event, () => host.selectSession(row().key, undefined, row()))
            }
          >
            <RailSessionGlyph session={row()} label={label()} />
          </a>
        )}
      </Show>
    );
  const drop = () => host.sessionOrganizer.sidebarZoneDropTarget;
  let pin: HTMLDivElement | undefined;
  let press: RailPinTouchPress | undefined;
  const cancelTouchPress = (event?: Event) => {
    if (!press || (event instanceof PointerEvent && event.pointerId !== press.pointerId)) {
      return;
    }
    clearTimeout(press.timer);
    press.timer = undefined;
    if (!press.opened) {
      press = undefined;
    }
  };
  const captureClick = (event: MouseEvent) => {
    if (!press?.opened) {
      return;
    }
    press = undefined;
    if (event.detail !== 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const openMenu = (event: MouseEvent | KeyboardEvent) => {
    if (!host.sidebarSnapshot) {
      handleContextMenuEvent(event, trigger ?? pin ?? null, (menuTrigger, x, y) =>
        host.sidebarMenus.openRailPinMenu(serialized, label(), x, y, menuTrigger),
      );
    }
  };
  onSettled(() => () => {
    clearTimeout(press?.timer);
    if (host.sidebarMenus.railPins.get(serialized) === pin) {
      host.sidebarMenus.railPins.delete(serialized);
    }
  });
  // A pinned portal stays on the rail while it is closed, so it can still be unpinned there.
  const available = () =>
    entry.type === "person" ||
    entry.type === "portal" ||
    Boolean(session()) ||
    (entry.type === "route" && host.sidebarMenus.isRouteEnabled(entry.route)) ||
    (entry.type === "plugin" && Boolean(tab() || plugin()));
  return (
    <Show when={available()}>
      <div
        ref={[
          (element: HTMLDivElement) => {
            pin = element;
            host.sidebarMenus.railPins.set(serialized, element);
          },
          nativeListener("click", captureClick, true),
        ]}
        class={[
          "sidebar-rail__pin",
          drop()?.entry === serialized ? `sidebar-zone-entry--drop-${drop()?.position}` : undefined,
        ]}
        data-sidebar-entry={serialized}
        tabindex={-1}
        // A portal link carries its own title once its portal is known.
        title={host.sidebarMenus.railPinMenuPosition || entry.type === "portal" ? "" : label()}
        draggable={!host.sidebarSnapshot ? "true" : "false"}
        onContextMenu={openMenu}
        onKeyDown={openMenu}
        onFocusIn={(event) => {
          if (event.target instanceof HTMLElement && event.target.matches("a, button")) {
            trigger = event.target;
          }
        }}
        onPointerDown={(event) => {
          const target = event.target.closest<HTMLElement>("a, button");
          if (target && pin?.contains(target)) {
            trigger = target;
          }
          clearTimeout(press?.timer);
          press = undefined;
          if (host.sidebarSnapshot || event.pointerType !== "touch" || !event.isPrimary) {
            return;
          }
          const current: RailPinTouchPress = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            opened: false,
          };
          press = current;
          current.timer = setTimeout(() => {
            current.timer = undefined;
            if (host.sidebarSnapshot || !pin?.isConnected) {
              press = undefined;
              return;
            }
            current.opened = true;
            host.sidebarMenus.openRailPinMenu(
              serialized,
              label(),
              current.x,
              current.y,
              trigger ?? pin,
            );
          }, 500);
        }}
        onPointerMove={(event) => {
          if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) {
            cancelTouchPress(event);
          }
        }}
        onPointerUp={cancelTouchPress}
        onPointerCancel={cancelTouchPress}
        onDragStart={(event) => {
          cancelTouchPress(event);
          if (!host.sidebarSnapshot) {
            host.sessionOrganizer.startSidebarEntryDrag(event, entry);
          }
        }}
        onDragEnd={() => host.sessionOrganizer.finishSidebarEntryDrag()}
        onDragOver={(event) => host.sessionOrganizer.handleSidebarZoneDragOver(event, serialized)}
        onDrop={(event) => host.sessionOrganizer.handleSidebarZoneDrop(event, serialized)}
      >
        {content}
      </div>
    </Show>
  );
}

function RailSessionGlyph(props: { session: SidebarRecentSession; label: string }) {
  const subagentsWorking = createMemo(
    () => (props.session.subagentSummary?.runningChildCount ?? props.session.runningChildCount) > 0,
  );
  const ownRunActive = () => props.session.isRunVisuallyActive ?? props.session.hasActiveRun;
  const waitLabel = createMemo(() => resolveSessionYieldWaitLabel(props.session.yieldWaitReasons));
  const awaitingMessage = () =>
    !ownRunActive() && props.session.yieldWaitReasons?.includes("message");
  const runningLabel = () => {
    const label = waitLabel();
    return !ownRunActive() && label ? t(label) : undefined;
  };
  const initials = () =>
    (props.label.match(/[\p{L}\p{N}]+/gu) ?? [])
      .slice(0, 2)
      .map((word) => Array.from(word)[0])
      .join("")
      .toUpperCase();
  return (
    <SessionGlyph
      content={
        awaitingMessage() ? (
          <SessionMessageWaitIcon />
        ) : props.session.icon ? (
          <SessionIcon icon={props.session.icon} inlineGlyph />
        ) : (
          <span class="sidebar-rail__monogram" aria-hidden="true">
            {initials() || "?"}
          </span>
        )
      }
      running={
        ownRunActive() || (!awaitingMessage() && (Boolean(waitLabel()) || subagentsWorking()))
      }
      runningLabel={runningLabel()}
      queued={ownRunActive() && props.session.status === "queued" && !subagentsWorking()}
      badge={props.session.unread ? renderSessionUnreadBadge() : undefined}
    />
  );
}

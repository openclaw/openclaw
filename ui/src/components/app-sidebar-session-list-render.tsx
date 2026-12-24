import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import { isSessionRouteId } from "../app-route-paths.ts";
import { readPresenceEntries, resolveCurrentSelfUser } from "../app/user-profile.ts";
import {
  presenceViewerActivity,
  type PresenceActivity,
  projectPresenceViewers,
} from "../lib/presence-users.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../lib/reactive/observers.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { readVisibleTime } from "../lib/reactive/visible-clock.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { nextSessionSnoozeWakeAt } from "../lib/sessions/session-snooze.ts";
import { renderSidebarNavLink as SidebarNavLink } from "./app-sidebar-nav-menus.tsx";
import type { SessionCatalogGroupsRenderer } from "./app-sidebar-session-catalog-render.tsx";
import {
  renderPersonalSessionEmpty,
  renderSessionListError,
} from "./app-sidebar-session-filter-summary.tsx";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
  PersonHeaders,
  SessionCatalogRenderSnapshot,
} from "./app-sidebar-session-render-types.ts";
import { renderChildSessionLoadError } from "./app-sidebar-session-row-render.tsx";
import { renderSessionSection as SessionSection } from "./app-sidebar-session-section-render.tsx";
import { sidebarPinnedSessionRows } from "./app-sidebar-session-types.ts";
import { areSessionCatalogsSettled } from "./session-data-catalog.ts";
import { Icon } from "./solid/icon.tsx";

function RosterLoadMore(props: {
  host: SidebarSessionListHost;
  hasMore: boolean;
  loading: boolean;
  focusList: () => void;
}) {
  const [button, setButton] = createSignal<HTMLButtonElement>();
  const label = () =>
    t(
      props.loading
        ? "common.loading"
        : props.host.effectiveSessionsGrouping() === "none"
          ? "chat.selectors.loadMoreSessions"
          : "chat.selectors.loadMoreRosterSessions",
    );
  createIntersectionObserver(
    () => {
      const target = button();
      return target ? [target] : [];
    },
    (entries) => {
      const host = props.host;
      if (
        host.effectiveSessionsGrouping() === "none" &&
        host.effectiveSessionSortMode() !== "people" &&
        entries.some((entry) => entry.isIntersecting)
      ) {
        void host.loadMoreSidebarSessions();
      }
    },
  );
  return (
    <Show when={props.hasMore}>
      <div class="sidebar-session-pagination sidebar-session-pagination--roster">
        <button
          ref={setButton}
          type="button"
          class="sidebar-session-pagination__button"
          aria-label={label()}
          disabled={props.loading}
          aria-busy={props.loading ? "true" : "false"}
          onClick={(event) => {
            const trigger = event.currentTarget;
            const document = trigger.ownerDocument;
            const hadFocus = document.activeElement === trigger;
            const focusList = props.focusList;
            void props.host.loadMoreSidebarSessions().then(() => {
              if (!hadFocus) {
                return;
              }
              document.defaultView?.requestAnimationFrame(() => {
                if (document.activeElement === document.body) {
                  if (trigger.isConnected) {
                    trigger.focus({ preventScroll: true });
                  } else {
                    focusList();
                  }
                }
              });
            });
          }}
        >
          {props.loading ? <span class="session-run-spinner" aria-hidden="true" /> : undefined}
          {label()}
        </button>
      </div>
    </Show>
  );
}

function renderSessionListBody(params: Parameters<typeof renderSessionList>[0]) {
  const host = createMemo(() => params.host);
  const personHeaders = createMemo<PersonHeaders | undefined>(() => {
    if (host().sessionsGrouping !== "person") {
      return undefined;
    }
    const selfUser = resolveCurrentSelfUser({
      snapshotUser: host().sessionDataContext?.gateway.snapshot.selfUser,
      presenceEntries: readPresenceEntries(host().sessionData.presencePayload),
      presenceInstanceId: host().sessionData.presenceInstanceId,
    });
    const presence = new Map<string, PresenceActivity>();
    for (const user of projectPresenceViewers(
      host().sessionData.presencePayload,
      selfUser,
      host().sessionData.presenceInstanceId,
    )) {
      if (user.identity?.type === "profile") {
        presence.set(user.identity.id, presenceViewerActivity(user));
      }
    }
    return {
      presence,
      selfProfileId: selfUser?.identity?.type === "profile" ? selfUser.identity.id : undefined,
    };
  });
  const catalogsBySectionId = createMemo(
    () => new Map(params.catalogs.catalogs.map((catalog) => [`catalog:${catalog.id}`, catalog])),
  );
  return (
    <For each={params.sections} keyed={(section) => section.id}>
      {(section) => (
        <Show
          when={section().id.startsWith("catalog:")}
          fallback={
            <SessionSection host={host()} section={section()} personHeaders={personHeaders()} />
          }
        >
          <Show when={catalogsBySectionId().get(section().id)}>
            {(catalog) => (
              <params.catalogRenderer
                host={host()}
                snapshot={params.catalogs}
                catalog={catalog()}
              />
            )}
          </Show>
        </Show>
      )}
    </For>
  );
}
export function renderSessionList(params: {
  host: SidebarSessionListHost;
  empty: boolean;
  sections: RenderableSessionSection[];
  nativeSessionsHaveMore: boolean;
  nativeSessionsLoading: boolean;
  catalogs: SessionCatalogRenderSnapshot;
  catalogRenderer: SessionCatalogGroupsRenderer;
}) {
  const host = createMemo(() => params.host);
  let list: HTMLDivElement;
  return renderSessionListFrame(
    host,
    <div ref={(element) => (list = element)} class="sidebar-recent-sessions" tabindex={-1}>
      {renderSessionListBody(params)}
      <RosterLoadMore
        host={host()}
        hasMore={params.nativeSessionsHaveMore}
        loading={params.nativeSessionsLoading}
        focusList={() => list.focus({ preventScroll: true })}
      />
      {renderPersonalSessionEmpty(
        host(),
        params.empty && params.sections.every((section) => section.totalRowCount === 0),
        host().connected &&
          host().sessionData.sessionsResult !== null &&
          !host().sessionData.sessionsLoading &&
          !host().sessionData.sessionListError &&
          !params.nativeSessionsHaveMore &&
          params.catalogs.catalogs.length === 0 &&
          areSessionCatalogsSettled(host().sessionData),
      )}
      {host().sessionsStatusFilter === "archived" && params.empty ? (
        <span class="sidebar-session-empty-hint">{t("sessionsView.noArchivedSessions")}</span>
      ) : undefined}
    </div>,
  );
}
function PinnedSessionSection(params: { host: SidebarSessionListHost }) {
  const pinWindow = createMemo(() => params.host.gatewayPinWindow);
  const sampled = createMemo(() => ({ result: pinWindow(), at: performance.now() }));
  createTimeout(
    () => params.host.sessionData.wakeSidebarSessions(),
    () => {
      const { result, at } = sampled();
      if (!result) {
        return undefined;
      }
      const zone = params.host.sidebarZone();
      const listed = new Set(result.sessions.map((row) => row.key));
      const outside = zone.entries.flatMap((entry) => {
        const row =
          entry.type === "session" &&
          !entry.rail &&
          !listed.has(entry.key) &&
          zone.sessionRows.get(entry.key);
        return row && !row.archived ? [row] : [];
      });
      const wake = nextSessionSnoozeWakeAt(outside, result.ts);
      if (
        wake === null ||
        (result.activityExpiresAt !== undefined && result.activityExpiresAt + 1 <= wake)
      ) {
        return undefined;
      }
      return Math.min(2_147_483_647, Math.max(0, wake - result.ts - (performance.now() - at)));
    },
  );
  const section = createMemo((): RenderableSessionSection | undefined => {
    const host = params.host;
    const zone = host.sidebarZone();
    const sessions = host.sessionDataContext?.sessions;
    const gatewayTime = host.gatewayPinTime;
    const now = gatewayTime ?? Date.now();
    const hasSnoozedPins =
      gatewayTime === undefined && nextSessionSnoozeWakeAt(zone.sessionRows.values(), now) !== null;
    const rows = sidebarPinnedSessionRows(
      zone,
      (key) => sessions?.archiveVisibility(key),
      hasSnoozedPins ? readVisibleTime(1_000) : now,
    );
    if (rows.length === 0) {
      return undefined;
    }
    const collapsed = host.collapsedSessionSections.has("pinned");
    return {
      id: "pinned",
      rows,
      totalRowCount: rows.length,
      visibleRowCount: collapsed ? 0 : rows.length,
      visibleLimit: rows.length,
      collapsedVisibleRowCount: rows.length,
      renderHeader: true,
    };
  });
  return (
    <Show when={section()}>
      {(pinned) => (
        <div class="sidebar-recent-sessions sidebar-recent-sessions--pinned">
          <SessionSection host={params.host} section={pinned()} personHeaders={undefined} />
        </div>
      )}
    </Show>
  );
}

/** The session list omits the main session, so one-agent mode needs its own way back to it. */
function HomeSessionLink(props: { host: SidebarSessionListHost }) {
  const agentId = createMemo(() => props.host.expandedAgentId());
  const mainKey = createMemo(() => props.host.selectedAgentMainSessionKey(agentId()));
  // A saved pin can lack a row to show. Only a pin on screen replaces this link.
  const pinned = createMemo(() => {
    const zone = props.host.sidebarZone();
    return zone.entries.some(
      (entry) =>
        entry.type === "session" &&
        !entry.rail &&
        zone.sessionRows.has(entry.key) &&
        areUiSessionKeysEquivalent(entry.key, mainKey()),
    );
  });
  return (
    <Show when={props.host.sidebarAgentsMode === "chip" && !pinned()}>
      <div class="sidebar-home-link">
        <SidebarNavLink
          href={
            sessionNavigationTarget({
              face: "chat",
              sessionKey: mainKey(),
              fallbackAgentId: agentId(),
              basePath: props.host.basePath,
            }).href
          }
          icon={<Icon name="home" />}
          label={t("assistantPanel.home")}
          active={
            isSessionRouteId(props.host.activeRouteId) &&
            areUiSessionKeysEquivalent(props.host.getRouteSessionKey(), mainKey())
          }
          onNavigate={() => props.host.openMainSession(agentId())}
        />
      </div>
    </Show>
  );
}

export function renderSessionListFrame(host: () => SidebarSessionListHost, body: JSX.Element) {
  const home = createMemo(() =>
    host().sidebarAgentsMode === "roster" ? null : host().mainSessionRow(),
  );
  const loadKeys = createMemo(() => {
    const homeValue = home();
    return homeValue
      ? host().projectHomeSession(homeValue, host().expandedAgentId()).childLoadParentKeys
      : [];
  });
  const homeLoadKeys = createMemo(() => {
    const loadKeysValue = loadKeys();
    const homeValue = home();
    return loadKeysValue?.length ? loadKeysValue : homeValue ? [homeValue.key] : [];
  });
  return (
    <section
      class={[
        "sidebar-sessions",
        host().sessionOrganizer.sessionListRemovalDrop && "sidebar-sessions--removal-drop",
      ]}
      onDragOver={(event: DragEvent) => host().sessionOrganizer.handleSessionListDragOver(event)}
      onDragLeave={(event: DragEvent) => host().sessionOrganizer.handleSessionListDragLeave(event)}
      onDrop={(event: DragEvent) => host().sessionOrganizer.handleSessionListDrop(event)}
    >
      {host().sessionData.sessionsStartingUp && !host().sidebarSnapshot ? (
        <div
          class="sidebar-session-empty-hint sidebar-session-empty-hint--startup"
          role="status"
          aria-live="polite"
        >
          <span class="btn__spinner" aria-hidden="true" /> {t("agentStartup.short")}
        </div>
      ) : undefined}
      <For each={homeLoadKeys()}>{(key) => renderChildSessionLoadError(host, key)}</For>
      {host().sessionOrganizer.isDraggingChildSession ? (
        <div class="sidebar-session-root-drop" data-session-root-drop="" role="status">
          {t("sessionsView.moveToTopLevel")}
        </div>
      ) : undefined}
      {renderSessionListError(host())}
      <HomeSessionLink host={host()} />
      <PinnedSessionSection host={host()} />
      {body}
    </section>
  );
}

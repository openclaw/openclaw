import type { JSX } from "@solidjs/web";
import { createMemo, For, onSettled, Show } from "solid-js";
import type {
  SessionCatalogHost,
  SessionCatalogSession,
} from "../../../packages/gateway-protocol/src/index.ts";
import { normalizeCatalogTimestamp } from "../../../packages/gateway-protocol/src/public-session-catalog.ts";
import { normalizeSessionColorValue } from "../../../packages/gateway-protocol/src/session-agent-status.js";
import { formatUiError } from "../lib/format-error.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { t } from "../lib/reactive/i18n.ts";
import { buildCatalogSessionKey, type CatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import { openCatalogSessionInTerminal } from "../lib/sessions/catalog-terminal.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { renderHoverMarquee } from "../lib/solid/hover-marquee.tsx";
import {
  CATALOG_SESSION_GROUP_LIMIT,
  catalogSessionGroups,
  createCatalogSessionRowRef,
  formatSidebarTimestamp,
} from "./app-sidebar-session-catalog-row.ts";
import {
  sessionCatalogFailed,
  sessionCatalogPageFailed,
} from "./app-sidebar-session-catalog-state.ts";
import {
  catalogErrorMessages,
  type CatalogSessionMenuRequest,
  type CatalogRowControls,
  catalogSessionActivity,
  isCatalogSessionRunning,
} from "./app-sidebar-session-catalogs.ts";
import type { SessionCatalogGroupsParams } from "./app-sidebar-session-render-types.ts";
import { renderSessionTree as SessionTree } from "./app-sidebar-session-row-render.tsx";
import { renderSidebarSessionSectionHeader as SessionSectionHeader } from "./app-sidebar-session-section-header.tsx";
import { canWriteSidebarGroups } from "./app-sidebar-session-types.ts";
import { hasProviderBrandIcon } from "./provider-icon-data.ts";
import { Icon } from "./solid/icon.tsx";
import { renderNewSessionLink as NewSessionLink } from "./solid/new-session-link.tsx";
import { ProviderBrandIcon } from "./solid/provider-icon.tsx";
import { SessionGlyph, SessionRowBadges } from "./solid/session-presentation.tsx";
import { SidebarSessionActions } from "./solid/sidebar-session-actions.tsx";
export { applySessionCatalogPage } from "./app-sidebar-session-catalog-pages.ts";
export {
  memoizedSidebarCatalogRows,
  revealSidebarCatalogSelection,
} from "./app-sidebar-session-catalog-row.ts";

export type SessionCatalogGroupsRenderer = typeof renderSessionCatalogGroups;
type CatalogGroup = NonNullable<ReturnType<typeof catalogSessionGroups>>["groups"][number];
function catalogSection(params: SessionCatalogGroupsParams, hostId: string, group?: CatalogGroup) {
  const key = params.catalog.id + ":" + hostId;
  const grouping = params.snapshot.projectGrouping;
  const id = group
    ? `catalog-${group.kind}:${key}:${group.key}`
    : grouping === "none"
      ? `catalog-host:${key}`
      : `catalog-${grouping}-ungrouped:${key}`;
  const legacy = group?.legacySectionKey && `catalog-project:${key}:${group.legacySectionKey}`;
  const closed = params.host.collapsedSessionSections;
  return { id, collapsedId: closed.has(id) ? id : legacy && closed.has(legacy) ? legacy : null };
}
function windowExpanded(params: SessionCatalogGroupsParams, id: string) {
  return (params.host.sessionData.visibleSessionLimits.get(id) ?? 0) > CATALOG_SESSION_GROUP_LIMIT;
}
function renderCatalogHosts(params: SessionCatalogGroupsParams, flat = false) {
  const Host = (props: { source: SessionCatalogHost }) =>
    renderCatalogHostGroup(params, () => props.source, flat);
  return (
    <For each={params.catalog.visibleHosts} keyed={(host) => host.hostId}>
      {(host) => <Host source={host()} />}
    </For>
  );
}
function renderCatalogHostGroup(
  params: SessionCatalogGroupsParams,
  readHost: () => SessionCatalogHost,
  flat: boolean,
) {
  const readCatalog = () => params.catalog;
  const readLiveRowsByKey = () => params.snapshot.projectedRows;
  const identity = createMemo(() => ({ catalogId: readCatalog().id, hostId: readHost().hostId }));
  const errorHelp = createMemo(() => {
    const readHostValue = readHost();
    return readHostValue.error
      ? formatUiError(`[${readHostValue.error.code}] ${readHostValue.error.message}`)
      : undefined;
  });
  const projectGroups = createMemo(() => {
    const readHostValue = readHost();
    return catalogSessionGroups(readHostValue.sessions, params.snapshot.projectGrouping);
  });
  function renderCatalogSessionRow(readSession: () => SessionCatalogSession, projectChild = false) {
    const timestamp = createMemo(() =>
      normalizeCatalogTimestamp(
        readSession().recencyAt ?? readSession().updatedAt ?? readSession().createdAt,
      ),
    );
    const catalogKey = createMemo(() => {
      const readCatalogValue = readCatalog();
      const readHostValue = readHost();
      const readSessionValue = readSession();
      return {
        catalogId: readCatalogValue.id,
        hostId: readHostValue.hostId,
        threadId: readSessionValue.threadId,
        ...(readSessionValue.sourceHomeId
          ? {
              sourceHomeId: readSessionValue.sourceHomeId,
            }
          : {}),
      } satisfies CatalogSessionKey;
    });
    const identityKey = createMemo(() => buildCatalogSessionKey(catalogKey()));
    const key = createMemo(
      () =>
        readSession().sessionKey ??
        buildCatalogSessionKey(catalogKey(), params.snapshot.newSessionAgentId),
    );
    const label = createMemo(() => readSession().name || readSession().threadId);
    const meta = createMemo(() => formatSidebarTimestamp(timestamp()));
    const routeId = "chat";
    const target = createMemo(() =>
      sessionNavigationTarget({
        face: routeId,
        sessionKey: key(),
        fallbackAgentId: params.snapshot.newSessionAgentId,
        basePath: params.snapshot.basePath,
        mainKey: params.snapshot.mainKey,
      }),
    );
    const catalogMenu = createMemo<CatalogSessionMenuRequest>(() => ({
      key: catalogKey(),
      originalUrl: readSession().originalUrl,
      agentId: params.snapshot.newSessionAgentId,
      routeId,
      navigation: target().options,
      profileRelation: readHost().profileRelation,
      canOpenTerminal: readSession().canOpenTerminal === true,
      canDelete: readSession().canArchive && readCatalog().capabilities.archive,
      name: readSession().name ?? readSession().threadId,
      displayName: readSession().name,
      meta: meta(),
    }));
    const menuOpen = createMemo(() =>
      params.host.sidebarMenus.catalogMenuView.isOpenFor(catalogKey()),
    );
    const adoptedRow = createMemo(() => params.snapshot.projectedRows.get(key()));
    const rowRef = createCatalogSessionRowRef(
      () => params.host,
      () => ({
        key: key(),
        identityKey: identityKey(),
        catalogKey: catalogKey(),
        nativeSessionKey: adoptedRow()?.key,
      }),
    );
    const color = createMemo(() => normalizeSessionColorValue(readSession().color ?? ""));
    const active = createMemo(() => key() === params.snapshot.routeSessionKey);
    const running = () => isCatalogSessionRunning(readSession(), adoptedRow());
    const canOpenTerminal = () =>
      readSession().canOpenTerminal === true && params.snapshot.terminalAvailable;
    const openMenu = (x: number, y: number, trigger?: HTMLElement) =>
      params.host.sidebarMenus.catalogMenu.open(catalogMenu(), x, y, trigger);
    const CatalogRow = () => {
      const controls: CatalogRowControls = {};
      const openMenuFromEvent: JSX.EventHandler<HTMLDivElement, MouseEvent | KeyboardEvent> = (
        event,
      ) =>
        handleContextMenuEvent(
          event,
          event instanceof KeyboardEvent ? (controls.catalogMenu ?? null) : null,
          (trigger, x, y) => openMenu(x, y, trigger ?? undefined),
        );
      const marqueeLabel = (
        <Show
          when={JSON.stringify([label(), readSession().status, readSession().pullRequest])}
          keyed
        >
          {(_identity) => <>{renderHoverMarquee(label(), "sidebar-recent-session__name")}</>}
        </Show>
      );
      let element: HTMLDivElement;
      let previousFocus: Element | null;
      onSettled(() => rowRef(element, controls, previousFocus));
      return (
        <div
          ref={(node) => {
            element = node;
            previousFocus = document.activeElement;
          }}
          class={[
            "sidebar-recent-session session-row-host sidebar-recent-session--single-line",
            {
              "sidebar-recent-session--colored": Boolean(color()),
              "sidebar-recent-session--active": active(),
              "sidebar-recent-session--catalog-project-child": projectChild,
              "session-row-host--running": running(),
              "sidebar-recent-session--menu-open": menuOpen(),
            },
          ]}
          style={color() ? `--session-color: var(--session-color-${color()})` : undefined}
          data-session-key={key()}
          data-catalog-session-key={identityKey()}
          data-session-row-action-count="1"
          role="listitem"
          onContextMenu={openMenuFromEvent}
          onKeyDown={openMenuFromEvent}
        >
          <a
            ref={(node) => (controls.link = node)}
            href={target().href}
            class="sidebar-recent-session__link"
            aria-current={active() ? "page" : undefined}
            onClick={(event: MouseEvent) =>
              handleNavigationClick(event, () => {
                if (params.snapshot.catalogOpenTarget === "terminal" && canOpenTerminal()) {
                  openCatalogSessionInTerminal(
                    params.host,
                    catalogKey(),
                    params.snapshot.newSessionAgentId,
                  );
                } else {
                  params.host.prepareSessionNavigation(
                    key(),
                    target().options.pathname,
                    readHost().profileRelation,
                  );
                  params.host.onNavigate?.(routeId, target().options);
                }
              })
            }
          >
            <span class="sidebar-session-indicator">
              {running() ? <SessionGlyph content={undefined} running={running()} /> : undefined}
            </span>
            <span class="sidebar-recent-session__text">
              <span class="sidebar-recent-session__title-row"> {marqueeLabel} </span>
              <span class="sidebar-recent-session__details">
                <span class="sidebar-recent-session__details-endcap">
                  {<SessionRowBadges pullRequest={readSession().pullRequest} />}
                </span>
              </span>
            </span>
          </a>
          <SidebarSessionActions
            label={label}
            expanded={menuOpen}
            triggerRef={(node) => {
              node.dataset.catalogSessionMenu = "true";
              controls.catalogMenu = node;
            }}
            onMenu={(trigger) => {
              const rect = trigger.getBoundingClientRect();
              openMenu(rect.right, rect.bottom + 4, trigger);
            }}
          />
        </div>
      );
    };
    return (
      <Show when={adoptedRow()} fallback={<CatalogRow />}>
        {(liveRow) => (
          <SessionTree
            host={params.host}
            session={liveRow()}
            display={{
              catalogIdentityKey: identityKey(),
              rowRef,
              pullRequest: readSession().pullRequest,
            }}
          />
        )}
      </Show>
    );
  }

  function CatalogRows(rowProps: {
    sessions: readonly SessionCatalogSession[];
    sectionId?: string;
    projectChild?: boolean;
  }) {
    const expanded = () => !rowProps.sectionId || windowExpanded(params, rowProps.sectionId);
    return (
      <For
        each={
          expanded() ? rowProps.sessions : rowProps.sessions.slice(0, CATALOG_SESSION_GROUP_LIMIT)
        }
        keyed={(session) =>
          buildCatalogSessionKey({
            catalogId: identity().catalogId,
            hostId: identity().hostId,
            threadId: session.threadId,
            ...(session.sourceHomeId ? { sourceHomeId: session.sourceHomeId } : {}),
          })
        }
      >
        {(session) => renderCatalogSessionRow(session, rowProps.projectChild === true)}
      </For>
    );
  }
  if (flat) {
    return <CatalogRows sessions={readHost().sessions} />;
  }
  function CatalogPagination(pageProps: {
    sessions: readonly SessionCatalogSession[];
    sectionId: string;
  }) {
    const expanded = () => windowExpanded(params, pageProps.sectionId);
    const label = () =>
      expanded() ? t("chat.messages.showLess") : t("chat.selectors.loadMoreSessions");
    return (
      <Show when={pageProps.sessions.length > CATALOG_SESSION_GROUP_LIMIT}>
        <div class="sidebar-session-pagination sidebar-session-pagination--catalog">
          <button
            type="button"
            class="sidebar-session-pagination__button"
            aria-label={label()}
            onClick={() =>
              params.host.setVisibleSessionLimit(
                pageProps.sectionId,
                expanded() ? CATALOG_SESSION_GROUP_LIMIT : pageProps.sessions.length,
              )
            }
          >
            {label()}
          </button>
        </div>
      </Show>
    );
  }
  const flatSessions = createMemo(() => projectGroups()?.ungrouped ?? readHost().sessions);
  const flatSectionId = () => catalogSection(params, readHost().hostId).id;
  const showHostHeading = createMemo(() => readHost().kind !== "gateway");
  return (
    <section class="sidebar-session-catalog-host" data-session-catalog-host={readHost().hostId}>
      {showHostHeading() ? (
        <div
          class="sidebar-session-catalog-host__head"
          aria-label={errorHelp() ? `${readHost().label}: ${errorHelp()}` : readHost().label}
          title={errorHelp() ?? readHost().label}
        >
          <span class="sidebar-session-group-toggle__lead" aria-hidden="true">
            <span class="sidebar-session-group-toggle__icon">
              <Icon name="monitor" />
            </span>
          </span>
          <span class="sidebar-session-catalog-host__label">{readHost().label}</span>
          <span
            class={[
              "sidebar-session-catalog-host__count",
              { "sidebar-session-catalog-host__count--error": Boolean(readHost().error) },
            ]}
            aria-hidden="true"
          >
            {readHost().error ? <Icon name="alertTriangle" /> : readHost().sessions.length}
          </span>
        </div>
      ) : undefined}
      <div class="sidebar-session-catalog-host__sessions" role="list" aria-label={readHost().label}>
        {projectGroups() ? (
          <For each={projectGroups()!.groups} keyed={(group) => group.key}>
            {(group) => {
              const section = createMemo(() => catalogSection(params, readHost().hostId, group()));
              const collapsed = () => Boolean(section().collapsedId);
              const activity = createMemo(() =>
                catalogSessionActivity(group().sessions, readLiveRowsByKey()),
              );
              return (
                <div class="sidebar-session-catalog-project" role="listitem">
                  <button
                    type="button"
                    class="sidebar-session-catalog-project__head"
                    data-session-catalog-project={group().key}
                    aria-expanded={collapsed() ? "false" : "true"}
                    title={group().title}
                    onClick={() => params.host.toggleSection(section().collapsedId ?? section().id)}
                  >
                    <span class="sidebar-session-catalog-project__icon" aria-hidden="true">
                      <Icon name={collapsed() ? "chevronRight" : "chevronDown"} />
                    </span>
                    <span class="sidebar-session-catalog-project__label">{group().label}</span>
                    <Show when={collapsed() && activity().running}>
                      <span
                        class="session-run-spinner"
                        role="img"
                        aria-label={t("sessionsView.activeRun")}
                      />
                    </Show>
                    <span class="sidebar-session-catalog-project__count" aria-hidden="true">
                      {group().sessions.length}
                    </span>
                  </button>
                  {collapsed() ? undefined : (
                    <>
                      <div
                        class="sidebar-session-catalog-project__sessions"
                        role="list"
                        aria-label={`${readHost().label}: ${group().label}`}
                      >
                        <CatalogRows
                          sessions={group().sessions}
                          sectionId={section().id}
                          projectChild
                        />
                      </div>
                      <CatalogPagination sessions={group().sessions} sectionId={section().id} />
                    </>
                  )}
                </div>
              );
            }}
          </For>
        ) : undefined}
        <CatalogRows sessions={flatSessions()} sectionId={flatSectionId()} />
      </div>
      <CatalogPagination sessions={flatSessions()} sectionId={flatSectionId()} />
    </section>
  );
}
export function renderSessionCatalogGroups(params: SessionCatalogGroupsParams) {
  const readCatalog = () => params.catalog;
  const readLiveRowsByKey = () => params.snapshot.projectedRows;
  const flat = () => params.host.sessionsRunningOnly;
  const newSessionAccess = createMemo(() => params.host.readNewSessionAccess());
  const canWriteGroups = createMemo(() => canWriteSidebarGroups(params.host));
  const sectionId = createMemo(() => `catalog:${readCatalog().id}`);
  const collapsed = createMemo(() => params.host.collapsedSessionSections.has(sectionId()));
  const rows = createMemo(() => readCatalog().visibleHosts.flatMap((host) => host.sessions));
  const activity = createMemo(() => catalogSessionActivity(rows(), readLiveRowsByKey()));
  let viewMenuTrigger: HTMLButtonElement | undefined;
  const hasActiveRun = createMemo(() => activity().running);
  const hasUnread = createMemo(() => activity().unread);
  const hasBrandIcon = createMemo(() => hasProviderBrandIcon(readCatalog().id));
  const availableHosts = createMemo(() =>
    readCatalog()
      .hosts.filter((host) => host.nextCursor && !host.pending && !sessionCatalogPageFailed(host))
      .map((host) => host.hostId),
  );
  const hasMore = createMemo(() => {
    const { hosts, visibleHosts } = readCatalog();
    if (flat()) {
      return availableHosts().length > 0;
    }
    if (hosts.length !== 1) {
      return hosts.some((host) => Boolean(host.nextCursor));
    }
    if (!hosts[0]?.nextCursor) {
      return false;
    }
    const host = visibleHosts[0];
    if (!host || host.sessions.length <= CATALOG_SESSION_GROUP_LIMIT) {
      return true;
    }
    const grouping = params.snapshot.projectGrouping;
    const grouped = catalogSessionGroups(host.sessions, grouping);
    const group = grouped?.groups[0];
    if (group && group.sessions.length !== host.sessions.length) {
      return true;
    }
    const section = catalogSection(params, host.hostId, group);
    return Boolean(section.collapsedId) || windowExpanded(params, section.id);
  });
  const canCreateSession = createMemo(() => readCatalog().capabilities.startTerminal === true);
  const errorMessages = createMemo(() => catalogErrorMessages(readCatalog()));
  const hasError = createMemo(() => errorMessages().length > 0);
  const retry = () => {
    const catalog = readCatalog();
    return (
      (flat() || catalog.requiresFreshList) &&
      (sessionCatalogFailed(catalog) ||
        (catalog.requiresFreshList &&
          catalog.error &&
          !catalog.hosts.some((host) => host.sessions.length || host.nextCursor)))
    );
  };
  const catalogNotice = createMemo(() => {
    const catalog = readCatalog();
    const messages = new Set<string>();
    for (const source of [catalog, ...catalog.hosts]) {
      if (!source.error) {
        continue;
      }
      const label =
        "hostId" in source && source.error.message !== catalog.error?.message
          ? `${catalog.label} · ${source.label}`
          : catalog.label;
      const message = formatUiError(source.error.message || source.error.code);
      messages.add(`${label}: ${message}`);
    }
    return [...messages].join("; ");
  });
  const loadingMore = createMemo(() => {
    const catalog = readCatalog();
    return (
      params.snapshot.loadingMoreCatalogIds.has(catalog.id) ||
      ((catalog.requiresFreshList || (flat() && !hasMore() && !retry())) &&
        (catalog.pending || catalog.hosts.some((host) => host.pending)))
    );
  });
  const errorMessage = createMemo(() => errorMessages().join("; "));
  const errorHelp = createMemo(() =>
    t("chat.sidebar.catalogDiscoveryHelp", {
      error: errorMessage(),
    }),
  );
  const sectionDrag = (event: DragEvent) => {
    if (canWriteGroups()) {
      params.host.sessionOrganizer.sectionDrag(event, sectionId());
    }
  };
  const continuationButton = (additional = false) => (
    <button
      type="button"
      class="sidebar-session-catalog-load-more"
      data-session-catalog-load-more={additional ? undefined : readCatalog().id}
      disabled={loadingMore()}
      aria-busy={loadingMore() ? "true" : "false"}
      title={hasError() ? errorHelp() : undefined}
      onClick={() =>
        void params.host.sessionData.loadMoreSessionCatalog(
          readCatalog().id,
          !additional && retry() ? "retry" : flat() ? availableHosts() : "more",
        )
      }
    >
      {flat() ? `${readCatalog().label} · ` : undefined}
      {!additional && loadingMore()
        ? t("common.loading")
        : !additional && retry()
          ? t("common.retry")
          : t("chat.selectors.loadMoreSessions")}
    </button>
  );
  const continuation = () => (
    <>
      <Show when={hasMore() || retry() || (flat() && loadingMore())}>{continuationButton()}</Show>
      <Show
        when={
          flat() &&
          retry() &&
          hasMore() &&
          !readCatalog().requiresFreshList &&
          !sessionCatalogPageFailed(readCatalog())
        }
      >
        {continuationButton(true)}
      </Show>
    </>
  );
  const grouped = () => (
    <div
      class={[
        "sidebar-recent-sessions__group sidebar-recent-sessions__group--zone-coding",
        params.host.sessionOrganizer.sidebarSectionDropTarget?.sectionId === sectionId() &&
          `sidebar-recent-sessions__group--section-drop-${params.host.sessionOrganizer.sidebarSectionDropTarget.position}`,
        {
          "sidebar-recent-sessions__group--collapsed": collapsed(),
          "sidebar-recent-sessions__group--dragging":
            params.host.sessionOrganizer.draggingSidebarSection === sectionId(),
        },
      ]}
      data-session-section={sectionId()}
      onDragOver={sectionDrag}
      onDragLeave={(event) => params.host.sessionOrganizer.sectionDragLeave(event, sectionId())}
      onDrop={sectionDrag}
    >
      <SessionSectionHeader
        sectionId={sectionId()}
        organizer={params.host.sessionOrganizer}
        status={
          hasError()
            ? {
                label: `${readCatalog().label}: ${errorHelp()}`,
                expanded: !collapsed(),
                title: errorHelp(),
                onToggle: () => params.host.toggleSection(sectionId()),
                content: (
                  <span
                    class="sidebar-session-group-count sidebar-session-group-count--error"
                    data-session-catalog-error={readCatalog().id}
                    aria-hidden="true"
                  >
                    <Icon name="alertTriangle" />
                  </span>
                ),
              }
            : undefined
        }
        draggable={canWriteGroups()}
        onContextMenu={(event) => {
          event.preventDefault();
          params.host.sidebarMenus.openCatalogViewMenu(
            readCatalog().id,
            event.clientX,
            event.clientY,
            viewMenuTrigger ?? event.currentTarget,
          );
        }}
        content={
          <>
            <button
              type="button"
              class="sidebar-session-group-toggle"
              aria-expanded={collapsed() ? "false" : "true"}
              aria-label={
                hasError() ? `${readCatalog().label}: ${errorHelp()}` : readCatalog().label
              }
              title={hasError() ? errorHelp() : undefined}
              onClick={() => params.host.toggleSection(sectionId())}
            >
              <span
                class={[
                  "sidebar-session-group-toggle__lead",
                  { "sidebar-session-group-toggle__lead--branded": hasBrandIcon() },
                ]}
                aria-hidden="true"
              >
                {hasBrandIcon() ? (
                  <ProviderBrandIcon
                    provider={readCatalog().id}
                    class="sidebar-session-catalog-provider-icon"
                  />
                ) : undefined}
                <span class="sidebar-session-group-toggle__icon">
                  <Icon name={collapsed() ? "chevronRight" : "chevronDown"} />
                </span>
              </span>
              {renderHoverMarquee(readCatalog().label, "sidebar-recent-sessions__label-text")}
              {collapsed() && hasActiveRun() ? (
                <span
                  class="session-run-spinner"
                  role="img"
                  aria-label={t("sessionsView.activeRun")}
                  title={t("sessionsView.activeRun")}
                />
              ) : hasUnread() ? (
                <span class="session-unread-dot" role="img" aria-label={t("sessionsView.unread")} />
              ) : undefined}
            </button>
            <button
              ref={(element) => (viewMenuTrigger = element)}
              type="button"
              class={[
                "sidebar-session-group-actions sidebar-session-sort sidebar-session-catalog-grouping",
                { "sidebar-session-sort--filtered": params.host.sessionOwnerFilterActive },
              ]}
              data-session-catalog-view-menu={readCatalog().id}
              title={t("chat.sidebar.catalogViewOptions")}
              aria-label={t("chat.sidebar.catalogViewOptions")}
              aria-haspopup="menu"
              aria-expanded={
                params.host.sidebarMenus.catalogViewMenuPosition?.catalogId === readCatalog().id
                  ? "true"
                  : "false"
              }
              onClick={(event) => {
                event.stopPropagation();
                params.host.sidebarMenus.toggleCatalogViewMenu(
                  readCatalog().id,
                  event.currentTarget,
                );
              }}
            >
              <Icon name="listFilter" />
            </button>
            {canCreateSession() ? (
              <NewSessionLink
                basePath={params.snapshot.basePath}
                agentId={params.snapshot.newSessionAgentId}
                target={{ catalogId: readCatalog().id }}
                class="sidebar-session-group-actions sidebar-session-new sidebar-session-catalog-new"
                label={`${t("chat.runControls.newSession")} — ${readCatalog().label}`}
                disabledReason={(() => {
                  const access = newSessionAccess();
                  return access.allowed ? undefined : access.reason;
                })()}
                onOpen={(agentId, target) => params.host.requestOpenNewSession(agentId, target)}
              />
            ) : undefined}
          </>
        }
      />
      {collapsed() ? undefined : (
        <>
          <div class="sidebar-recent-sessions__list">{renderCatalogHosts(params)}</div>
          {continuation()}
        </>
      )}
    </div>
  );
  return (
    <Show when={flat()} fallback={grouped()}>
      <Show when={readCatalog().visibleHosts.length > 0}>
        <div class="sidebar-recent-sessions__list" role="list" aria-label={readCatalog().label}>
          {renderCatalogHosts(params, true)}
        </div>
      </Show>
      <Show when={catalogNotice()}>
        <span class="sidebar-session-empty-hint" role="status">
          {catalogNotice()}
        </span>
      </Show>
      {continuation()}
    </Show>
  );
}

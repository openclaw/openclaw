import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { createEffect, createMemo, Errored, For, latest, Loading, Show } from "solid-js";
import type { ThemeBranding } from "../../../packages/gateway-protocol/src/theme.ts";
import type { GatewayControlUiPluginTab } from "../api/gateway.ts";
import type { AgentsListResult } from "../api/types.ts";
import {
  isSettingsNavigationRouteVisible,
  navigationIconForRoute,
  SETTINGS_SEARCHABLE_SUBPAGE_ROUTES,
  subtitleForRoute,
  titleForRoute,
  visibleSettingsNavigationGroups,
  type SettingsSearchBlock,
} from "../app-navigation.ts";
import { pathForRoute, pluginTabLocation, type RouteId, pluginTabKey } from "../app-route-paths.ts";
import type { AgentSelectionCapability } from "../app/agent-selection.ts";
import type { ApplicationNavigationOptions } from "../app/context.ts";
import type { NativeDeviceSettingsCapability } from "../app/native-device-settings.ts";
import { beginNativeWindowDragFromTopInset } from "../app/native-window-drag.ts";
import { i18n } from "../i18n/index.ts";
import { registerRouteSubtitlesEnglish } from "../i18n/locales/en-route-subtitles.ts";
import { registerSettingsSidebarEnglish } from "../i18n/locales/en-settings-sidebar.ts";
import {
  countAgentLabels,
  listSelectableAgents,
  normalizeAgentLabel,
} from "../lib/agents/display.ts";
import type { AgentIdentityCapability } from "../lib/agents/identity.ts";
import type { GatewayStatus as GatewayStatusKind } from "../lib/gateway-status.ts";
import { isComposingKeyboardEvent } from "../lib/ime.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { projectAgentSelection } from "../lib/reactive/application.ts";
import { i18nRevision, t } from "../lib/reactive/i18n.ts";
import { liveValue } from "../lib/reactive/live-value.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { themeBrandingProjection } from "../lib/reactive/theme-branding.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  settingsNavigationLabelForRoute,
  settingsNavigationOwnerRoute,
} from "../lib/settings-navigation.ts";
import {
  createSettingsSearchTextMatcher,
  settingsSearchTitleRank,
} from "../lib/settings-search-text.ts";
import type { AgentSelectOption } from "./agent-select-types.ts";
import type { GatewayStatusProps } from "./gateway-status.ts";
import { isIconName } from "./icon-data.ts";
import { createSettingsAgentTrigger } from "./settings-agent-trigger.ts";
import {
  SettingsSaveIndicator,
  type SettingsSaveIndicatorProps,
} from "./settings-save-indicator.tsx";
import "./agent-select-registration.ts";
import { SidebarBuildChip } from "./sidebar-build-chip.tsx";
import "../styles/settings.css";
import { GatewayStatus } from "./solid/gateway-status.tsx";
import { IconButton } from "./solid/icon-button.tsx";
import { Icon } from "./solid/icon.tsx";
import { ThemeBrandingIcon } from "./theme-brand-icon.tsx";

registerRouteSubtitlesEnglish();

registerSettingsSidebarEnglish();

type AgentRosterRow = AgentsListResult["agents"][number];

export type SettingsSidebarProps = {
  presentation?: "sidebar" | "embed-list" | "embed-page";
  basePath: string;
  activeRouteId: RouteId;
  pluginTabs?: readonly GatewayControlUiPluginTab[];
  activePluginTab?: GatewayControlUiPluginTab;
  embeddedPluginTitle?: string;
  agents: readonly AgentRosterRow[];
  agentRosterRead?: Promise<unknown> | null;
  agentIdentity: AgentIdentityCapability;
  settingsAgentSelection: AgentSelectionCapability;
  activePathname?: string;
  activeSearch?: string;
  activeHash?: string;
  connectionStatus: GatewayStatusKind | null;
  footerStatus?: GatewayStatusProps | null;
  lastError: string | null;
  gatewayVersion: string;
  searchQuery: string;
  searchSchemaReady?: () => boolean;
  searchSchemaRequest?: Promise<unknown> | null;
  onRetrySearchSchema?: () => void;
  searchBlockMatches?: readonly SettingsSearchBlock[];
  searchParams?: Parameters<
    typeof import("../pages/config/settings-search.ts").findSettingsSearchBlocks
  >[0];
  onExit: () => void;
  /** Escape from an empty search; a subpage goes up a level instead of leaving. */
  onEscape?: () => void;
  onRetryConnect: () => void;
  onNavigate: (routeId: RouteId, options?: ApplicationNavigationOptions) => void;
  onSearchQueryChange: (query: string) => void | Promise<void>;
  saveIndicator: SettingsSaveIndicatorProps;
  canAdmin?: boolean;
  nativeDeviceSettings?: NativeDeviceSettingsCapability | null;
};

type SettingsNavigationGroupView = {
  key: RouteId | "search-results";
  labelKey: string | null;
  items: readonly SettingsNavigationItemView[];
  plugins?: readonly GatewayControlUiPluginTab[];
};

type SettingsNavigationItemView = {
  routeId: RouteId;
  /** False when only this page's sections matched; their rows name the page. */
  showPage: boolean;
  blocks: readonly SettingsSearchBlock[];
};

function buildAgentRosterOptions(agents: AgentRosterRow[]) {
  const agentIds = new Set(agents.map((agent) => agent.id));
  const labelCounts = countAgentLabels(agents);
  const childrenById = new Map<string, AgentRosterRow[]>();
  const roots: AgentRosterRow[] = [];
  for (const agent of agents) {
    const creatorAgentId = agent.creatorAgentId;
    if (creatorAgentId && creatorAgentId !== agent.id && agentIds.has(creatorAgentId)) {
      const children = childrenById.get(creatorAgentId) ?? [];
      children.push(agent);
      childrenById.set(creatorAgentId, children);
    } else {
      roots.push(agent);
    }
  }
  const options: AgentSelectOption[] = [];
  const visited = new Set<string>();
  const append = (agent: AgentRosterRow, creatorLabel?: string): void => {
    if (visited.has(agent.id)) {
      return;
    }
    visited.add(agent.id);
    const label = normalizeAgentLabel(agent);
    const duplicate = label !== agent.id && (labelCounts.get(label) ?? 0) > 1;
    options.push({
      value: agent.id,
      label,
      agent,
      description:
        [
          duplicate ? agent.id : undefined,
          creatorLabel && t("agents.createdBy", { id: creatorLabel }),
        ]
          .filter(Boolean)
          .join(" · ") || undefined,
    });
    for (const child of childrenById.get(agent.id) ?? []) {
      append(child, duplicate ? `${label} (${agent.id})` : label);
    }
  };
  roots.forEach((agent) => append(agent));
  // Match the CLI tree: malformed cycles cannot make configured agents disappear.
  agents.forEach((agent) => append(agent));
  return options;
}

function SettingsNavigationItem(props: {
  sidebar: SettingsSidebarProps;
  routeId: RouteId;
  tab?: GatewayControlUiPluginTab;
  branding: ThemeBranding;
}) {
  const location = () =>
    props.tab
      ? pluginTabLocation(props.tab, props.sidebar.basePath)
      : { pathname: pathForRoute(props.routeId, props.sidebar.basePath), search: "" };
  const active = () =>
    props.tab
      ? props.sidebar.activePluginTab?.pluginId === props.tab.pluginId &&
        props.sidebar.activePluginTab?.id === props.tab.id
      : settingsNavigationOwnerRoute(props.sidebar.activeRouteId) === props.routeId;
  const icon = () =>
    isIconName(props.tab?.icon) ? props.tab.icon : navigationIconForRoute(props.routeId);
  const navigate = () =>
    props.tab
      ? props.sidebar.onNavigate(props.routeId, location())
      : props.sidebar.onNavigate(props.routeId);
  return (
    <a
      href={`${location().pathname}${location().search}`}
      class={["settings-sidebar__item", { "settings-sidebar__item--active": active() }]}
      aria-current={active() ? "page" : undefined}
      onClick={(event) => handleNavigationClick(event, navigate)}
    >
      <span class="settings-sidebar__item-icon" aria-hidden="true">
        <Show when={props.routeId === "custodian"} fallback={<Icon name={icon()} />}>
          <ThemeBrandingIcon branding={props.branding} />
        </Show>
      </span>
      <span class="settings-sidebar__item-label">
        {
          (i18nRevision(),
          props.branding,
          props.tab?.label ??
            settingsNavigationLabelForRoute(
              props.routeId,
              props.sidebar.nativeDeviceSettings?.snapshot,
            ))
        }
      </span>
      <Show when={props.sidebar.presentation === "embed-list"}>
        <span class="settings-row__chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      </Show>
    </a>
  );
}

function SettingsBlockItem(props: { sidebar: SettingsSidebarProps; block: SettingsSearchBlock }) {
  const pageLabel = () =>
    settingsNavigationLabelForRoute(
      props.block.routeId,
      props.sidebar.nativeDeviceSettings?.snapshot,
    );
  const pathname = () =>
    props.block.pathname ?? pathForRoute(props.block.routeId, props.sidebar.basePath);
  const active = () =>
    props.sidebar.activeRouteId === props.block.routeId &&
    (props.block.pathname === undefined || props.sidebar.activePathname === props.block.pathname) &&
    props.sidebar.activeHash === props.block.hash &&
    (props.block.search === undefined || props.sidebar.activeSearch === props.block.search);
  return (
    <a
      href={pathname() + (props.block.search ?? "") + props.block.hash}
      class={[
        "settings-sidebar__item settings-sidebar__subitem",
        { "settings-sidebar__subitem--active": active() },
      ]}
      aria-current={active() ? "location" : undefined}
      onClick={(event) =>
        handleNavigationClick(event, () => {
          props.sidebar.onNavigate(props.block.routeId, {
            ...(props.block.pathname ? { pathname: props.block.pathname } : {}),
            ...(props.block.search ? { search: props.block.search } : {}),
            hash: props.block.hash,
          });
        })
      }
    >
      <span class="settings-sidebar__item-icon" aria-hidden="true">
        <Icon name={navigationIconForRoute(props.block.routeId)} />
      </span>
      <span class="settings-sidebar__subitem-text">
        <span class="settings-sidebar__subitem-label">{props.block.label}</span>
        <Show when={pageLabel() !== props.block.label}>
          <span class="settings-sidebar__subitem-page">{pageLabel()}</span>
        </Show>
      </span>
      <Show when={props.sidebar.presentation === "embed-list"}>
        <span class="settings-row__chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      </Show>
    </a>
  );
}

function SettingsAgentSelector(props: SettingsSidebarProps & { inHeader?: boolean }) {
  const identitySource = createMemo(() => props.agentIdentity);
  const selectionSource = createMemo(() => props.settingsAgentSelection);
  const identities = createMemo(() => projectOwner(identitySource(), (source) => source.entries()));
  const selection = createMemo(() => projectAgentSelection(selectionSource()));
  let readIdentityTargets: () => readonly (string | null)[] = () => [
    selection().read().state.selectedId,
  ];
  createEffect(
    () => {
      identities().read();
      return {
        source: identitySource(),
        ids: [...new Set([selection().read().state.selectedId, ...readIdentityTargets()])],
      };
    },
    ({ source, ids }) => {
      void source.ensure(ids);
    },
  );
  const triggerAttrs = createSettingsAgentTrigger(() => props.agentRosterRead);
  const roster = createMemo(() => props.agents);
  const agents = createMemo(() =>
    listSelectableAgents(roster()).map((agent) =>
      Object.assign({}, agent, {
        id: normalizeAgentId(agent.id),
        creatorAgentId: agent.creatorAgentId
          ? normalizeAgentId(agent.creatorAgentId)
          : agent.creatorAgentId,
      }),
    ),
  );
  const options = createMemo(() => buildAgentRosterOptions(agents()));
  return (
    <div class={["settings-sidebar__agent", { "settings-sidebar__agent--header": props.inHeader }]}>
      <openclaw-agent-select
        class="agent-select--workspace-target"
        prop:options={options()}
        prop:triggerAttrs={triggerAttrs}
        prop:identityTargetsRef={(read) => {
          readIdentityTargets = read;
        }}
        prop:onIdentityTargetsChange={() => void identitySource().ensure(readIdentityTargets())}
        prop:identityById={Object.fromEntries(
          identities()
            .read()
            .map((identity) => [identity.agentId, identity]),
        )}
        prop:value={selection().read().state.selectedId ?? ""}
        prop:accessibleLabel={t("agentScope.label")}
        prop:menuLabel={t("agentScope.label")}
        prop:disabled={options().length <= 1}
        prop:onSelect={(agentId: string) => props.settingsAgentSelection.set(agentId)}
      />
    </div>
  );
}

function SettingsConnectionStatus(props: SettingsSidebarProps) {
  return (
    <Show
      when={props.connectionStatus !== null}
      fallback={<SettingsSaveIndicator {...props.saveIndicator} />}
    >
      <GatewayStatus
        kind={props.connectionStatus}
        lastError={props.lastError}
        onRetry={props.onRetryConnect}
        announce
      />
    </Show>
  );
}

function EmbeddedSettingsHeader(props: SettingsSidebarProps) {
  return (
    <header class="native-embed-header">
      <Show when={props.presentation === "embed-page"}>
        <button
          class="native-embed-header__back btn btn--ghost"
          type="button"
          aria-label={t("common.back")}
          onClick={() => props.onExit()}
        >
          <span aria-hidden="true">
            <Icon name="chevronLeft" />
          </span>
          {t("common.back")}
        </button>
      </Show>
      <h1 class="page-title">
        {props.presentation === "embed-list"
          ? t("nav.settings")
          : (props.embeddedPluginTitle ??
            settingsNavigationLabelForRoute(
              props.activeRouteId,
              props.nativeDeviceSettings?.snapshot,
            ))}
      </h1>
      <SettingsConnectionStatus {...props} />
    </header>
  );
}

export function renderSettingsSidebar(props: SettingsSidebarProps) {
  const query = createMemo(() => props.searchQuery);
  let searchInput: HTMLInputElement | undefined;
  const clearSearch = () => {
    void props.onSearchQueryChange("");
    searchInput?.focus();
  };
  function SettingsSearch() {
    return (
      <div class="settings-sidebar__search" role="search">
        <span class="settings-sidebar__search-icon" aria-hidden="true">
          <Icon name="search" />
        </span>
        <input
          class="settings-sidebar__search-input"
          type="search"
          autocomplete="off"
          spellcheck="false"
          aria-label={t("nav.settingsSearchLabel")}
          placeholder={t("nav.settingsSearchPlaceholder")}
          ref={[(element) => (searchInput = element), liveValue(query)]}
          onInput={(event) => {
            void props.onSearchQueryChange(event.currentTarget.value);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || isComposingKeyboardEvent(event)) {
              return;
            }
            event.preventDefault();
            // Native input can be newer than the committed query projection.
            if (event.currentTarget.value) {
              event.currentTarget.value = "";
              void props.onSearchQueryChange("");
            } else {
              (props.onEscape ?? props.onExit)();
            }
          }}
        />
        <Show when={props.searchQuery}>
          <button
            type="button"
            class="settings-sidebar__search-clear"
            aria-label={t("nav.settingsSearchClear")}
            onClick={clearSearch}
          >
            <Icon name="x" />
          </button>
        </Show>
      </div>
    );
  }
  function SettingsNavigation() {
    const branding = themeBrandingProjection;
    const blockMatches = createMemo(
      () => {
        const locale = i18nRevision();
        const params = props.searchParams;
        const searchQuery = props.searchQuery;
        if (props.searchBlockMatches) {
          return { query: searchQuery, params, locale, matches: props.searchBlockMatches };
        }
        if (!searchQuery.trim() || !params) {
          return { query: searchQuery, params, locale, matches: [] };
        }
        return (async () => {
          const { findSettingsSearchBlocks } = await import("../pages/config/settings-search.ts");
          await i18n.prepareLocale();
          return { query: searchQuery, params, locale, matches: findSettingsSearchBlocks(params) };
        })();
      },
      { loadingValue: null },
    );
    const groups = createMemo<readonly SettingsNavigationGroupView[]>(() => {
      const locale = i18nRevision();
      branding.read();
      const searchQuery = props.searchQuery;
      const canAdmin = props.canAdmin !== false;
      const nativeDeviceSettings = props.nativeDeviceSettings ?? null;
      const navigationGroups = visibleSettingsNavigationGroups(canAdmin, nativeDeviceSettings);
      const normalizedQuery = normalizeLowercaseStringOrEmpty(searchQuery);
      if (!normalizedQuery) {
        return navigationGroups.map((group) => ({
          key: group.key,
          labelKey: group.labelKey,
          items: group.routes.map((routeId) => ({ routeId, showPage: true, blocks: [] })),
          plugins: group.labelKey === "nav.settingsGroupAgents" ? props.pluginTabs : undefined,
        }));
      }
      const completed = latest(blockMatches);
      const currentMatches =
        completed?.query === searchQuery &&
        completed.params === props.searchParams &&
        completed.locale === locale
          ? completed.matches
          : [];
      const visibleBlockMatches = currentMatches.filter((block) =>
        isSettingsNavigationRouteVisible(block.routeId, canAdmin, nativeDeviceSettings),
      );
      const sidebarRoutes = navigationGroups.flatMap((group) => group.routes);
      const searchableRoutes = [
        ...new Set([
          ...sidebarRoutes,
          ...SETTINGS_SEARCHABLE_SUBPAGE_ROUTES.filter((routeId) =>
            isSettingsNavigationRouteVisible(routeId, canAdmin, nativeDeviceSettings),
          ),
          ...visibleBlockMatches.map((block) => block.routeId),
        ]),
      ];
      const matches = createSettingsSearchTextMatcher(normalizedQuery);
      const pluginMatches = props.pluginTabs?.filter((tab) => matches(tab.label)) ?? [];
      const titlesForRoute = (routeId: RouteId) => [
        settingsNavigationLabelForRoute(routeId, nativeDeviceSettings?.snapshot),
        titleForRoute(routeId),
      ];
      const seenBlocks = new Set<string>();
      const blocks = visibleBlockMatches.filter((block) => {
        const blockKey = `${block.routeId}\u0000${block.pathname ?? ""}\u0000${block.search ?? ""}\u0000${block.hash}`;
        if (seenBlocks.has(blockKey)) {
          return false;
        }
        seenBlocks.add(blockKey);
        return true;
      });
      // A name match answers the query, so weaker matches only appear without one:
      // page and section names, then a group's name, then descriptions and keywords.
      let pageRoutes: readonly RouteId[] = searchableRoutes
        .filter((routeId) => titlesForRoute(routeId).some(matches))
        .toSorted(
          (a, b) =>
            settingsSearchTitleRank(titlesForRoute(a), normalizedQuery) -
            settingsSearchTitleRank(titlesForRoute(b), normalizedQuery),
        );
      let resultBlocks = blocks.filter((block) => matches(block.label));
      if (pageRoutes.length === 0 && resultBlocks.length === 0 && pluginMatches.length === 0) {
        const groupRoutes = navigationGroups.flatMap((group) =>
          group.labelKey && matches(t(group.labelKey)) ? group.routes : [],
        );
        pageRoutes =
          groupRoutes.length > 0
            ? [...new Set(groupRoutes)]
            : searchableRoutes.filter((routeId) => matches(subtitleForRoute(routeId)));
        resultBlocks = groupRoutes.length > 0 ? [] : blocks;
      }
      // A group's exact name also lists its pages, after any name matches.
      const exactGroupRoutes = navigationGroups
        .flatMap((group) =>
          group.labelKey && settingsSearchTitleRank([t(group.labelKey)], normalizedQuery) === 0
            ? group.routes
            : [],
        )
        .filter((routeId) => !pageRoutes.includes(routeId));
      const listedTitles = new Set(
        [...pageRoutes, ...exactGroupRoutes]
          .flatMap(titlesForRoute)
          .map(normalizeLowercaseStringOrEmpty),
      );
      const blocksByRoute = new Map<RouteId, SettingsSearchBlock[]>();
      for (const block of resultBlocks) {
        if (!listedTitles.has(normalizeLowercaseStringOrEmpty(block.label))) {
          blocksByRoute.set(block.routeId, [...(blocksByRoute.get(block.routeId) ?? []), block]);
        }
      }
      const items = [
        ...pageRoutes.map((routeId) => ({
          routeId,
          showPage: true,
          blocks: blocksByRoute.get(routeId) ?? [],
        })),
        ...[...blocksByRoute]
          .filter(
            ([routeId]) => !pageRoutes.includes(routeId) && !exactGroupRoutes.includes(routeId),
          )
          .map(([routeId, routeBlocks]) => ({ routeId, showPage: false, blocks: routeBlocks })),
        ...exactGroupRoutes.map((routeId) => ({
          routeId,
          showPage: true,
          blocks: blocksByRoute.get(routeId) ?? [],
        })),
      ];
      return items.length > 0 || pluginMatches.length > 0
        ? [{ key: "search-results", labelKey: null, items, plugins: pluginMatches }]
        : [];
    });
    function SearchCompletion() {
      return (
        <Loading
          on={props.searchSchemaRequest}
          fallback={
            <p class="settings-sidebar__empty" role="status">
              {t("common.loading")}
            </p>
          }
        >
          <Errored
            fallback={(_error, retry) => (
              <p class="settings-sidebar__empty" role="alert">
                {t("nav.settingsLoadFailed")}
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() => {
                    props.onRetrySearchSchema?.();
                    retry();
                  }}
                >
                  {t("common.retry")}
                </button>
              </p>
            )}
          >
            <Show
              when={Boolean(blockMatches()) && props.searchSchemaReady?.() !== false}
              fallback={
                <p class="settings-sidebar__empty" role="status">
                  {t("common.loading")}
                </p>
              }
            >
              <Show when={groups().length === 0}>
                <div class="settings-sidebar__empty settings-sidebar__empty--search">
                  <p role="status">{t("nav.settingsSearchNoResults")}</p>
                  <button type="button" class="btn btn--sm" onClick={clearSearch}>
                    {t("nav.settingsSearchClear")}
                  </button>
                </div>
              </Show>
            </Show>
          </Errored>
        </Loading>
      );
    }
    return (
      <nav
        class="settings-sidebar__nav"
        aria-label={t("common.settingsSections")}
        onScroll={(event) =>
          searchInput?.parentElement?.classList.toggle(
            "settings-sidebar__search--scrolled",
            event.currentTarget.scrollTop > 0,
          )
        }
      >
        <Errored
          fallback={(_error, retry) => (
            <p class="settings-sidebar__empty" role="alert">
              {t("nav.settingsLoadFailed")}
              <button type="button" class="btn btn--sm" onClick={retry}>
                {t("common.retry")}
              </button>
            </p>
          )}
        >
          <Loading
            fallback={
              <p class="settings-sidebar__empty" role="status">
                {t("common.loading")}
              </p>
            }
          >
            <For each={groups()} keyed={(group) => group.key}>
              {(group) => (
                <div class="settings-sidebar__group">
                  <Show when={group().labelKey}>
                    {(label) => <div class="settings-sidebar__group-label">{t(label())}</div>}
                  </Show>
                  <For each={group().items} keyed={(item) => item.routeId}>
                    {(item) => (
                      <>
                        <Show when={item().showPage}>
                          <SettingsNavigationItem
                            sidebar={props}
                            routeId={item().routeId}
                            branding={branding.read()}
                          />
                        </Show>
                        <For each={item().blocks} keyed={false}>
                          {(block) => <SettingsBlockItem sidebar={props} block={block()} />}
                        </For>
                      </>
                    )}
                  </For>
                  <For each={group().plugins} keyed={pluginTabKey}>
                    {(tab) => (
                      <SettingsNavigationItem
                        sidebar={props}
                        routeId="plugin"
                        tab={tab()}
                        branding={branding.read()}
                      />
                    )}
                  </For>
                </div>
              )}
            </For>
            <Show when={props.searchQuery.trim()}>
              <SearchCompletion />
            </Show>
          </Loading>
        </Errored>
      </nav>
    );
  }
  return (
    <Show
      when={props.presentation !== "embed-page"}
      fallback={
        <>
          <EmbeddedSettingsHeader {...props} />
          <SettingsAgentSelector {...props} />
        </>
      }
    >
      <Show
        when={props.presentation !== "embed-list"}
        fallback={
          <section class="settings-embed-list">
            <EmbeddedSettingsHeader {...props} />
            <SettingsAgentSelector {...props} />
            <SettingsSearch />
            <SettingsNavigation />
          </section>
        }
      >
        <aside class="settings-sidebar">
          <header class="settings-sidebar__header" onMouseDown={beginNativeWindowDragFromTopInset}>
            <IconButton
              class="settings-sidebar__back"
              icon="arrowLeft"
              label={t("nav.exitSettings")}
              onClick={() => props.onExit()}
            />
            <h1 class="settings-sidebar__title">{t("nav.settings")}</h1>
            <SettingsAgentSelector {...props} inHeader />
          </header>
          <SettingsSearch />
          <SettingsNavigation />
          <footer class="settings-sidebar__footer">
            <Show when={props.footerStatus}>
              {(status) => (
                <div class="sidebar-shell__footer">
                  <GatewayStatus {...status()} row />
                </div>
              )}
            </Show>
            <SidebarBuildChip
              basePath={props.basePath}
              gatewayVersion={props.gatewayVersion || null}
              variant="settings"
              onNavigate={() => props.onNavigate("about")}
            />
          </footer>
        </aside>
      </Show>
    </Show>
  );
}

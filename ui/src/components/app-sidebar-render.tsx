import type { JSX as SolidJSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onSettled, Show } from "solid-js";
import { isRouteId, pluginTabLocation, pluginTabKey, routeIdFromPath } from "../app-route-paths.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import type { NativeGateway, NativeGatewaysSnapshot } from "../app/native-gateways.runtime.ts";
import { isHomePanelAvailable } from "../app/panel-availability.ts";
import { currentThemeBranding } from "../app/theme-branding.ts";
import { CONTROL_UI_BUILD_INFO } from "../build-info.ts";
import { hasSameOriginGatewayTransport } from "../dev-gateway.ts";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../lib/avatar.ts";
import { resolveTrustedAvatarUrl } from "../lib/identity-avatar.ts";
import { KEYBOARD_SHORTCUT_COMBOS } from "../lib/keyboard-shortcut-contract.ts";
import { shouldHandleNavigationClick } from "../lib/navigation-click.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { HoverMarquee } from "../lib/solid/hover-marquee.tsx";
import {
  navigationDestination,
  type NavigationDestination,
} from "../plugins/navigation-sections.ts";
import { renderSidebarNavLink as SidebarNavLink } from "./app-sidebar-nav-menus.tsx";
import type { AppSidebarSessionNavigationElement } from "./app-sidebar-session-navigation.ts";
import { isIconName } from "./icon-data.ts";
import { HOME_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import { SidebarAttention } from "./sidebar-attention.tsx";
import { formatSidebarBuildSubtitle } from "./sidebar-build-chip-format.ts";
import type { SidebarPluginTab } from "./sidebar-snapshot-model.ts";
import { GatewayIdentityPlaceholder } from "./solid/gateway-connection-view.tsx";
import { GatewayStatus, gatewayStatusLabel } from "./solid/gateway-status.tsx";
import { Icon } from "./solid/icon.tsx";
import { useAvatarGatewayContext } from "./solid/identity-avatar-view.ts";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";
import { ShortcutHint } from "./solid/kbd.tsx";
import { renderNewSessionLink as NewSessionLink } from "./solid/new-session-link.tsx";
import { renderSessionUnreadBadge, SessionGlyph } from "./solid/session-presentation.tsx";
import { ThemeBrandIcon } from "./theme-brand-icon.tsx";

export type AppSidebarRenderHost = AppSidebarSessionNavigationElement & {
  readonly scroll?: { windowKeys(): string[] | undefined; rowFloor(): number };
  readonly nativeGatewaySnapshot: NativeGatewaysSnapshot | null;
  readonly people: import("./sidebar-people.ts").SidebarPeoplePreferences;
  readonly peopleView?: ReturnType<typeof import("./sidebar-people.ts").createSidebarPeople>;
  toggleSection(sectionId: string): void;
};

function readSidebarNativeGateway(host: AppSidebarRenderHost): NativeGateway | null {
  const snapshot = host.nativeGatewaySnapshot;
  return snapshot?.gateways.find((gateway) => gateway.id === snapshot.currentId) ?? null;
}

/**
 * The saved collapse choice. The page decides whether a sidebar shows at all, so a page
 * without one reads as collapsed; only this choice may expand or collapse the sidebar.
 */
export function sidebarCollapsedByChoice(host: AppSidebarRenderHost): boolean {
  return host.navigationCollapsedByChoice ?? host.navigationCollapsed;
}

const sidebarMarqueeOptions = { loop: true, delay: 300, speed: 35 };
function SidebarMenuTitle(props: { name: string }) {
  return (
    <span class="sidebar-agent-card__name">
      <HoverMarquee
        content={props.name}
        class="sidebar-agent-card__name-text"
        options={sidebarMarqueeOptions}
      />
      <span class="sidebar-agent-card__chevron" aria-hidden="true">
        <Icon name="chevronsUpDown" />
      </span>
    </span>
  );
}

export function renderSidebarAgentCard(host: AppSidebarRenderHost): SolidJSX.Element {
  let menuTrigger: HTMLButtonElement | undefined;
  const chipAgent = createMemo(() => host.activeChipAgent()),
    cardAgentId = () => chipAgent().activeId,
    rosterAgent = () => chipAgent().agent,
    cardAgents = () => chipAgent().agents,
    cardIdentity = () => chipAgent().identity;
  const gateway = () => host.sessionDataContext?.gateway;
  const bootstrapIdentity = createMemo(() =>
    gateway() && hasSameOriginGatewayTransport(gateway()?.connection.gatewayUrl ?? "")
      ? host.sessionDataContext?.config.current.assistantIdentity
      : undefined,
  );
  const cardAgent = createMemo(
    () =>
      rosterAgent() ??
      (bootstrapIdentity()?.agentId === cardAgentId()
        ? {
            id: cardAgentId(),
            name: bootstrapIdentity()?.name,
            identity: { avatar: bootstrapIdentity()?.avatar ?? undefined },
          }
        : undefined),
  );
  const cached = () =>
    host.sidebarSnapshot?.mode === "chip" && host.sidebarSnapshot.brand.agentId === cardAgentId()
      ? host.sidebarSnapshot.brand
      : null;
  const menuUnread = createMemo(() => host.otherAgentsHaveUnread());
  const cardName = createMemo(() => {
    const agent = cardAgent();
    return cached()?.name ?? (agent ? normalizeAgentLabel(agent, cardIdentity()) : "");
  });
  const avatarAuthReady = createMemo(() =>
    Boolean(
      gateway() &&
      (gateway()?.snapshot.hello ||
        gateway()?.connection.token.trim() ||
        gateway()?.connection.password.trim() ||
        bootstrapIdentity()?.agentId === cardAgentId()),
    ),
  );
  const avatarUrl = () =>
    cached()
      ? cached()!.avatar
      : cardAgent()
        ? resolveAgentAvatarUrl(cardAgent()!, cardIdentity())
        : null;
  const avatarText = () =>
    cached()
      ? (cached()!.textAvatar ?? null)
      : cardAgent()
        ? resolveAgentTextAvatar(cardAgent()!, cardIdentity())
        : null;
  const environment = () => host.sessionDataContext?.config?.current?.environment ?? null;
  const menuOpen = () => host.sidebarMenus.agentMenuPosition !== null;
  function AgentCard() {
    const avatarGateway = useAvatarGatewayContext();
    const avatar = () => {
      const url = avatarUrl();
      // Keep the sidebar's canonical-route policy; the avatar owns image loading.
      return url?.startsWith("/") ? resolveTrustedAvatarUrl(url, avatarGateway().origin) : url;
    };
    const menuLabel = () =>
      cardAgents().length > 1 ? t("agentChip.switchAgent") : t("agentChip.menuLabel");
    return (
      <openclaw-sidebar-agent-card
        style={{ display: "contents" }}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!menuOpen()) {
            host.sidebarMenus.toggleAgentMenu(menuTrigger ?? event.currentTarget);
          }
        }}
      >
        <div
          class={[
            "sidebar-agent-card",
            { "sidebar-agent-card--open": menuOpen(), "sidebar-agent-card--rail": true },
          ]}
        >
          <button
            ref={(element) => (menuTrigger = element)}
            type="button"
            class="sidebar-agent-card__main"
            aria-haspopup="menu"
            aria-expanded={menuOpen() ? "true" : "false"}
            aria-label={`${cardName()} · ${menuLabel()}`}
            onPointerMove={(event) => {
              if (cardAgents().length > 1) {
                host.sidebarMenus.scheduleAgentMenuHoverOpen(event.currentTarget, event);
              }
            }}
            onPointerLeave={() => host.sidebarMenus.handleAgentMenuTriggerPointerLeave()}
            onPointerDown={(event: PointerEvent) => {
              // The portaled menu has a hidden trigger; keep its outside-click
              // handler from dismissing hover-open state before click can pin it.
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              host.sidebarMenus.toggleAgentMenu(event.currentTarget);
            }}
          >
            <span
              class={[
                "sidebar-agent-card__avatar",
                { "sidebar-agent-card__avatar--environment": Boolean(environment()) },
              ]}
            >
              <Show
                when={!host.connectionPending}
                fallback={<GatewayIdentityPlaceholder kind="agent" />}
              >
                <AgentIdentityAvatar
                  agent={{
                    id: cardAgentId(),
                    avatar: avatar(),
                    textAvatar: avatarText(),
                    pending: Boolean(avatarUrl()?.startsWith("/") && !avatarAuthReady()),
                  }}
                />
              </Show>
              {menuUnread() && !menuOpen() ? (
                <span
                  class="session-unread-dot sidebar-agent-card__menu-unread"
                  role="img"
                  aria-label={t("sessionsView.unread")}
                />
              ) : null}
            </span>
            <span class="sidebar-agent-card__text">
              <SidebarMenuTitle name={cardName()} />
              {environment() ? (
                <span class="sidebar-agent-card__subtitle-row">
                  <span class="control-ui-environment-pill">{environment()?.label}</span>
                </span>
              ) : null}
            </span>
          </button>
        </div>
      </openclaw-sidebar-agent-card>
    );
  }
  return (
    <Show
      when={host.sidebarAgentsMode !== "roster" && (cardAgent() || cached())}
      fallback={renderSidebarWorkspaceHeader(host)}
    >
      <AgentCard />
    </Show>
  );
}

export function readSidebarBrandPresentation(host: AppSidebarRenderHost) {
  const config = host.sessionDataContext?.config.current;
  const chip = host.activeChipAgent();
  const branding = host.sessionDataContext?.theme.branding ?? currentThemeBranding();
  const agent = host.sidebarAgentsMode === "chip" ? chip.agent : undefined;
  return {
    agentId: agent?.id,
    textAvatar: agent ? resolveAgentTextAvatar(agent, chip.identity) : undefined,
    name: agent
      ? normalizeAgentLabel(agent, chip.identity)
      : readSidebarNativeGateway(host)?.name.trim() || branding.brandName,
    avatar: agent
      ? resolveAgentAvatarUrl(agent, chip.identity)
      : (config?.assistantIdentity.avatar ?? null),
    icon: branding.brandIcon,
    iconUrl: branding.artwork?.icons?.[branding.brandIcon]?.url,
    environment: config?.environment?.label ?? null,
  };
}

function renderSidebarWorkspaceHeader(host: AppSidebarRenderHost): SolidJSX.Element {
  let button: HTMLButtonElement | undefined;
  const focusHeader = () => button?.focus();
  onSettled(() => () => {
    if (host.sidebarMenus.focusAgentRoster === focusHeader) {
      host.sidebarMenus.focusAgentRoster = undefined;
    }
  });
  const currentBranding = () => host.sessionDataContext?.theme.branding ?? currentThemeBranding();
  const cached = () => (host.sidebarSnapshot?.brand.agentId ? null : host.sidebarSnapshot?.brand);
  const brand = () => cached() ?? readSidebarBrandPresentation(host);
  const branding = createMemo(() => {
    const current = currentBranding();
    const saved = cached();
    if (!saved) {
      return current;
    }
    const url = saved.iconUrl;
    return {
      ...current,
      brandName: saved.name,
      brandIcon: saved.icon,
      artwork: url ? { icons: { [saved.icon]: { url } } } : undefined,
    };
  });
  const name = () => brand().name;
  const menuOpen = () => host.sidebarMenus.agentMenuPosition !== null;
  return (
    <div class="sidebar-workspace-header sidebar-workspace-header--rail">
      <button
        type="button"
        class="sidebar-workspace-header__main"
        ref={(element: HTMLButtonElement) => {
          button = element;
          host.sidebarMenus.focusAgentRoster = focusHeader;
        }}
        aria-haspopup="menu"
        aria-expanded={menuOpen() ? "true" : "false"}
        aria-label={`${name()} · ${t("agentChip.workspaceMenuLabel")}`}
        onPointerMove={(event) =>
          host.sidebarMenus.scheduleAgentMenuHoverOpen(event.currentTarget, event)
        }
        onPointerLeave={() => host.sidebarMenus.handleAgentMenuTriggerPointerLeave()}
        onPointerDown={(event: PointerEvent) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          host.sidebarMenus.toggleAgentMenu(event.currentTarget);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!menuOpen()) {
            host.sidebarMenus.toggleAgentMenu(event.currentTarget);
          }
        }}
      >
        {host.connectionPending ? (
          <span class="sidebar-workspace-header__mark" aria-hidden="true">
            <GatewayIdentityPlaceholder kind="agent" />
          </span>
        ) : branding().brandIcon !== "claw" ? (
          <span
            class="sidebar-workspace-header__mark sidebar-workspace-header__mark--neutral"
            aria-hidden="true"
          >
            {branding().brandIcon === "mark" ? (
              <Icon name="mark" />
            ) : (
              <ThemeBrandIcon branding={branding()} aria-hidden="true" />
            )}
          </span>
        ) : (
          <span class="sidebar-workspace-header__mark" aria-hidden="true">
            <Icon name="lobster" />
          </span>
        )}
        <span class="sidebar-agent-card__text">
          <SidebarMenuTitle name={name()} />
          {host.sessionDataContext?.config.current.environment ? (
            <span class="control-ui-environment-pill">
              {host.sessionDataContext.config.current.environment.label}
            </span>
          ) : undefined}
        </span>
      </button>
    </div>
  );
}

export function SidebarNewSessionAction(props: {
  host: Pick<
    AppSidebarRenderHost,
    "basePath" | "expandedAgentId" | "readNewSessionAccess" | "requestOpenNewSession"
  >;
  class: string;
}) {
  const disabledReason = createMemo(() => {
    const access = props.host.readNewSessionAccess();
    return access.allowed ? undefined : access.reason;
  });
  return (
    <NewSessionLink
      basePath={props.host.basePath}
      agentId={props.host.expandedAgentId()}
      class={props.class}
      label={t("agentChip.newConversation")}
      showShortcut
      disabledReason={disabledReason()}
      onOpen={(agentId) => props.host.requestOpenNewSession(agentId)}
    />
  );
}

export function renderAppSidebarFooterBar(host: AppSidebarRenderHost): SolidJSX.Element {
  const context = useApplication();
  const railCreatePresented = createMemo<boolean>(
    (previous) => host.newSessionInRail && (host.navigationVisible || previous === true),
  );
  const profileGateway = projectGateway(context.gateway);
  const home = () => host.visibleHomeSession(host.expandedAgentId());
  const homeIsPage = () =>
    host.activeRouteId === "chat" &&
    areUiSessionKeysEquivalent(host.getRouteSessionKey(), host.selectedAgentMainSessionKey());
  const homeDock = projectOwner(
    context.assistantDock,
    (dock) => dock.homeOpen,
    (previous, next) => previous === next,
  );
  const connectionStatus = () => host.connectionStatus;
  const selfUser = createMemo(() => {
    profileGateway.read();
    const gateway = host.sessionDataContext?.gateway;
    return gateway ? gatewayPresentationScope(gateway).displayUser : null;
  });
  const displayUser = () => selfUser() ?? host.sidebarSnapshot?.footer;
  const selfLabel = () => displayUser()?.name ?? displayUser()?.email ?? t("nav.owner");
  const avatarUser = createMemo(() => ({
    id: "owner",
    ...displayUser(),
    name: selfLabel(),
    watchedSessions: [],
  }));
  const gateway = () => readSidebarNativeGateway(host);
  const buildSubtitle = () => formatSidebarBuildSubtitle(CONTROL_UI_BUILD_INFO);
  const gatewayPrimaryTag = () => (gateway()?.isPrimary ? t("nav.gateway.primaryTag") : null);
  const identityMenuLabel = () => t("profilePage.identity.menuButtonLabel", { name: selfLabel() });
  const connected = () => host.gatewayStatus?.kind === "connected";
  const statusLabel = () =>
    host.gatewayStatus?.kind && (!connected() || host.connectionRecovery)
      ? gatewayStatusLabel(host.gatewayStatus.kind, host.gatewayStatus.queuedCount)
      : connectionStatus()
        ? t(`connection.${connectionStatus()}`)
        : null;
  const identityDetail = () => {
    const status = statusLabel();
    if (status) {
      return status;
    }
    const selectedGateway = gateway();
    const detail = selectedGateway
      ? `${selectedGateway.name}${gatewayPrimaryTag() ? `, ${gatewayPrimaryTag()}` : ""}`
      : buildSubtitle();
    return connected()
      ? [detail, gatewayStatusLabel("connected")].filter(Boolean).join(", ")
      : detail;
  };
  const identityLabel = () =>
    identityDetail() ? `${identityMenuLabel()}: ${identityDetail()}` : identityMenuLabel();
  let identityAnchor!: HTMLDivElement;
  let flag!: HTMLDivElement;
  const [hovered, setHovered] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  const [flagOpen, setFlagOpen] = createSignal(false);
  const flagKind = createMemo(() => (host.connectionFlagAllowed ? host.gatewayStatus?.kind : null));
  createEffect(
    () => ({
      kind: flagKind(),
      transition: host.connectionFlagVisible,
      hover: !connected() && hovered(),
      focus: !connected() && focused(),
      footerControlsOverlap: host.footerControlsOverlap,
    }),
    (request, previous) => {
      if (!request.kind || !(request.transition || request.hover || request.focus)) {
        setFlagOpen(false);
        return;
      }
      // Measure only new open requests, not exits held open by another input.
      if (
        previous &&
        request.kind === previous.kind &&
        (!request.transition || previous.transition) &&
        (!request.hover || previous.hover) &&
        (!request.focus || previous.focus)
      ) {
        return;
      }
      const anchor = identityAnchor.getBoundingClientRect();
      const { width, height } = flag.getBoundingClientRect();
      // The hidden flag has a box; anchor its resting rect without the slide transform.
      const overlaps = request.footerControlsOverlap?.({
        left: anchor.right,
        right: anchor.right + width,
        top: anchor.bottom - height,
        bottom: anchor.bottom,
      });
      setFlagOpen(!overlaps);
    },
  );
  return (
    <div class="sidebar-footer-bar sidebar-footer-bar--one-action">
      <span class="sidebar-footer-actions">
        <openclaw-tooltip>
          <span slot="content">
            <ShortcutHint
              label={t("chat.openCommandPalette")}
              combo={KEYBOARD_SHORTCUT_COMBOS.commandPalette}
            />
          </span>
          <button
            type="button"
            class="sidebar-rail__button sidebar-brand__search sidebar-brand__desktop-control"
            aria-label={t("chat.openCommandPalette")}
            disabled={!host.onOpenPalette}
            onClick={() => host.onOpenPalette?.()}
          >
            <Icon name="search" />
          </button>
        </openclaw-tooltip>
        <Show when={railCreatePresented()}>
          <SidebarNewSessionAction host={host} class="sidebar-rail__button sidebar-new-session" />
        </Show>
        <openclaw-tooltip>
          <span slot="content">
            <ShortcutHint
              label={t("assistantPanel.toggle")}
              combo={KEYBOARD_SHORTCUT_COMBOS.homePanel}
            />
          </span>
          <button
            type="button"
            class="sidebar-brand__icon sidebar-footer-bar__home"
            aria-label={t("assistantPanel.toggle")}
            aria-current={homeIsPage() ? "page" : undefined}
            aria-pressed={homeDock.read() ? "true" : "false"}
            disabled={!isHomePanelAvailable(host.sessionDataContext?.gateway)}
            onClick={(event) => {
              window.dispatchEvent(new CustomEvent(HOME_PANEL_TOGGLE_EVENT));
              if (
                !isMobileNavLayout() &&
                !host.navigationCollapsed &&
                shouldHandleNavigationClick(event)
              ) {
                host.onToggleSidebar?.();
              }
            }}
          >
            <Show when={home()} fallback={<Icon name="home" />}>
              {(session) => {
                const running = () =>
                  ((session().isRunVisuallyActive ?? session().hasActiveRun) &&
                    session().status !== "queued") ||
                  session().hasRunningDescendant === true;
                return (
                  <SessionGlyph
                    content={<Icon name="home" />}
                    running={running()}
                    badge={
                      <Show when={session().unread && !running()}>
                        {renderSessionUnreadBadge()}
                      </Show>
                    }
                  />
                );
              }}
            </Show>
          </button>
        </openclaw-tooltip>
        <SidebarAttention
          cachedCount={host.sidebarSnapshot?.issuesCount}
          activeRouteId={host.activeRouteId}
          onNavigate={host.onNavigate}
          watchUpdateProgress={host.watchUpdateProgress}
        />
      </span>
      <div
        ref={(element) => (identityAnchor = element)}
        class="sidebar-identity-anchor"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocusIn={() => setFocused(true)}
        onFocusOut={(event) =>
          setFocused(
            event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget),
          )
        }
      >
        <button
          type="button"
          class="sidebar-identity-card"
          aria-haspopup="menu"
          aria-expanded={host.sidebarMenus.identityMenuPosition !== null ? "true" : "false"}
          title={flagOpen() || connected() ? "" : (statusLabel() ?? "")}
          data-connection-status={connectionStatus() ?? (host.connected ? "connected" : undefined)}
          aria-label={identityLabel()}
          onClick={(event) => host.sidebarMenus.toggleIdentityMenu(event.currentTarget)}
        >
          <span class="sidebar-identity-card__avatar">
            <Show
              when={!host.connectionPending}
              fallback={<GatewayIdentityPlaceholder kind="user" />}
            >
              <openclaw-viewer-avatar prop:user={avatarUser()} variant="footer" />
            </Show>
            <span class="sidebar-identity-card__status" aria-hidden="true" />
          </span>
          <span class="sidebar-identity-card__text">
            <HoverMarquee
              content={selfLabel()}
              class="sidebar-identity-card__name"
              options={sidebarMarqueeOptions}
            />
            {gateway() ? (
              <span class="sidebar-identity-card__gateway" aria-hidden="true">
                <span class="sidebar-gateway-name">{gateway()?.name}</span>
                {gatewayPrimaryTag() ? (
                  <span class="sidebar-gateway-primary">{gatewayPrimaryTag()}</span>
                ) : undefined}
              </span>
            ) : undefined}
          </span>
        </button>
        <Show when={flagKind()}>
          <div
            ref={(element) => (flag = element)}
            class="sidebar-connection-flag"
            data-open={flagOpen() ? "" : undefined}
          >
            <GatewayStatus {...host.gatewayStatus!} row />
          </div>
        </Show>
      </div>
    </div>
  );
}

export function sidebarNavigationDestinations(host: AppSidebarRenderHost): NavigationDestination[] {
  const live: NavigationDestination[] = host.pluginNavigation().map(navigationDestination);
  const saved = host.sidebarSnapshot ?? host.sidebarPluginSnapshot;
  if (!saved) {
    return live;
  }
  const registered = new Set(live.map((item) => item.key));
  return live.concat(
    saved.plugins.filter(
      (item): item is typeof item & NavigationDestination =>
        Boolean(item.href) && !registered.has(item.key),
    ),
  );
}

/** Prefer the registered link with its live actions, falling back to the saved display row. */
export function renderAppSidebarPluginEntry(
  host: AppSidebarRenderHost,
  key: string,
  readTab: () => SidebarPluginTab | undefined,
  section: () => boolean,
  current: (key: string, section: boolean) => boolean,
  triggerRef?: (element: HTMLAnchorElement) => void,
): SolidJSX.Element {
  const tab = () => {
    const cached = readTab();
    return cached && !host.pluginNavigation().some((item) => item.key === key) ? cached : undefined;
  };
  const tabEntry = createMemo(tab, { equals: (a, b) => Boolean(a) === Boolean(b) });
  return (
    <Show
      when={tabEntry()}
      keyed
      fallback={
        <openclaw-plugin-contributions
          prop:kind={"navigation"}
          prop:navigationKey={key}
          prop:navigationChildren={false}
          prop:navigationSection={section()}
          prop:navigationMenus={host.sidebarMenus}
        />
      }
    >
      {(initialTab) =>
        renderAppSidebarPluginTab(
          host,
          () => tab() ?? initialTab,
          () => current(key, section()),
          triggerRef,
        )
      }
    </Show>
  );
}

function renderAppSidebarPluginTab(
  host: AppSidebarRenderHost,
  tab: () => SidebarPluginTab,
  navigationCurrent: () => boolean,
  triggerRef?: (element: HTMLAnchorElement) => void,
): SolidJSX.Element {
  const routeId = createMemo(() => {
    const placement = tab().placement;
    const route = placement?.startsWith("route:") ? placement.slice("route:".length) : "";
    return isRouteId(route) ? route : null;
  });
  const location = createMemo(() => {
    const href = tab().href;
    if (!href) {
      return pluginTabLocation(tab(), host.basePath);
    }
    const { pathname, search, hash } = new URL(href, window.location.href);
    return { pathname, search, hash };
  });
  const iconName = createMemo(() => {
    const icon = tab().icon;
    return isIconName(icon) ? icon : "plug";
  });
  const active = () =>
    tab().href
      ? navigationCurrent()
      : host.activeRouteId === "plugin" && host.activePluginTabId === pluginTabKey(tab());
  const link = (
    <SidebarNavLink
      ref={triggerRef}
      href={`${location().pathname}${location().search}`}
      icon={<Icon name={iconName()} filled={active()} />}
      label={tab().label}
      active={active()}
      onNavigate={() => {
        const target = location();
        host.onNavigate?.(
          (tab().href && routeIdFromPath(target.pathname, host.basePath)) || "plugin",
          target,
        );
      }}
    />
  );
  return (
    <Show when={routeId()} fallback={link} keyed>
      {(route) => host.sidebarMenus.renderRoute(route, host)}
    </Show>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-sidebar-agent-card": HTMLAttributes<HTMLElement>;
    }
  }
}

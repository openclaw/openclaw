import type { JSX as SolidJSX } from "@solidjs/web";
import { createMemo, onSettled } from "solid-js";
import {
  DEFAULT_SETTINGS_ROUTE,
  titleForRoute,
  type NavigationRouteId,
} from "../app-navigation.ts";
import type { ApplicationNavigationOptions } from "../app/context.ts";
import type { NativeGatewaysSnapshot } from "../app/native-gateways.runtime.ts";
import { nativeGatewaysCapability } from "../app/native-gateways.runtime.ts";
import type { ThemeMode } from "../app/theme.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { KEYBOARD_SHORTCUT_COMBOS } from "../lib/keyboard-shortcut-contract.ts";
import type { PresenceViewer } from "../lib/presence-users.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../lib/reactive/layout-measurement.ts";
import { createMediaQuery } from "../lib/reactive/platform.ts";
import { requestDebugOverlayToggle } from "../pages/debug/debug-overlay-contract.ts";
import { SidebarDropdown, renderSidebarMenuAction } from "./app-sidebar-dropdown.tsx";
import { SidebarBuildChip } from "./sidebar-build-chip.tsx";
import {
  COMMAND_VALUE_PREFIX,
  renderSidebarHelpMenu,
  selectSidebarHelpLink,
} from "./sidebar-identity-menu-links.tsx";
import { Icon } from "./solid/icon.tsx";
import { KeyboardShortcut } from "./solid/kbd.tsx";
import { MenuHeading } from "./solid/menu-heading.tsx";
import "./solid/viewer-facepile.tsx";
import "./tooltip.ts";
import {
  createMenuControls,
  type MenuEntry,
  type MenuHandle,
  type MenuItem,
  type MenuItemBindings,
} from "./solid/menu.tsx";

function ThemeModeToggle(props: {
  mode: ThemeMode;
  menuAttributes?: MenuItemBindings;
  onChange?: (mode: ThemeMode, element: HTMLElement) => void;
}) {
  const label = () =>
    t(`common.${props.mode === "system" ? "system" : props.mode === "light" ? "light" : "dark"}`);
  const tooltip = () => t("common.colorModeOption", { mode: label() });
  return (
    <openclaw-theme-mode-toggle style={{ display: "contents" }}>
      <openclaw-tooltip prop:content={tooltip()}>
        <button
          {...props.menuAttributes}
          type="button"
          class="theme-mode-toggle"
          aria-label={tooltip()}
          onClick={(event) => {
            props.onChange?.(
              props.mode === "system" ? "light" : props.mode === "light" ? "dark" : "system",
              event.currentTarget,
            );
            const onClick = props.menuAttributes?.onClick;
            if (typeof onClick === "function") {
              onClick(event);
            }
          }}
        >
          <Icon
            name={props.mode === "system" ? "monitor" : props.mode === "light" ? "sun" : "moon"}
          />
        </button>
      </openclaw-tooltip>
    </openclaw-theme-mode-toggle>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-theme-mode-toggle": HTMLAttributes<HTMLElement>;
    }
  }
}

registerEnglishCatalog(registerUpdateActionsEnglish);

export type SidebarIdentityMenuParams = {
  position: { x: number; bottom: number; width: number; placement?: "right-end" };
  anchor?: HTMLElement;
  nativeGatewaySnapshot: NativeGatewaysSnapshot | null;
  basePath: string;
  gatewayVersion: string | null;
  updateAvailable: boolean;
  profileViewer?: PresenceViewer;
  canRetryConnection: boolean;
  themeMode: ThemeMode;
  onThemeChange?: (mode: ThemeMode, element: HTMLElement) => void;
  triggerWidth: number;
  onClose: (restoreFocus?: boolean) => void;
  onNavigate: (routeId: NavigationRouteId, options?: ApplicationNavigationOptions) => void;
  onRetryConnect?: () => void;
  extension?: {
    identity: { name: string; detail: string | null } | null;
    entries: MenuEntry[];
    signOut: MenuEntry[];
    onSelect: (value: string) => boolean;
  };
};

function renderGatewayHealth(health: NativeGatewaysSnapshot["gateways"][number]["health"]) {
  return (
    <span class="sidebar-gateway-health-slot">
      <span
        class="sidebar-gateway-health"
        data-health={health}
        role="img"
        aria-label={
          {
            ok: t("nav.gateway.connected"),
            error: t("nav.gateway.unreachable"),
            unknown: t("nav.gateway.unknown"),
          }[health]
        }
      />
    </span>
  );
}

function renderIdentityGateways(
  snapshot: NativeGatewaysSnapshot | null,
  onClose: SidebarIdentityMenuParams["onClose"],
): MenuItem | undefined {
  const capability = nativeGatewaysCapability();
  if (!capability) {
    return undefined;
  }
  const current = snapshot?.gateways.find((gateway) => gateway.id === snapshot.currentId);
  const gateways: MenuEntry[] = [
    ...(snapshot?.gateways ?? []).map((gateway): MenuItem => {
      const selected = gateway.id === snapshot?.currentId;
      const openWindow = (event: MouseEvent) => {
        if (capability.openWindow && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.stopPropagation();
          capability.openWindow(gateway.id);
          onClose(false);
        }
      };
      return {
        id: `gateway:${encodeURIComponent(gateway.id)}`,
        label: gateway.name,
        type: "radio",
        checked: selected,
        class: "sidebar-customize-menu__item",
        attributes: { onClick: openWindow, onContextMenu: openWindow },
        icon: renderGatewayHealth(gateway.health),
        content: <span class="sidebar-customize-menu__text">{gateway.name}</span>,
        details: (
          <span class="sidebar-gateway-details">
            {gateway.isPrimary ? (
              <span class="sidebar-gateway-primary">{t("nav.gateway.primaryTag")}</span>
            ) : undefined}
            {selected ? (
              <span class="sidebar-gateway-check" aria-hidden="true">
                <Icon name="check" />
              </span>
            ) : undefined}
          </span>
        ),
      };
    }),
    ...(current?.canPromote
      ? [
          renderSidebarMenuAction(
            "command:gateway-set-primary",
            t("nav.gateway.setPrimary"),
            "star",
          ),
        ]
      : []),
    renderSidebarMenuAction("command:gateway-settings", t("nav.gateway.openSettings"), "settings"),
  ];
  return {
    id: "command:gateways",
    label: current?.name ?? t("nav.gateway.sectionLabel"),
    class: "sidebar-customize-menu__item",
    icon: current ? renderGatewayHealth(current.health) : undefined,
    details: current?.isPrimary ? (
      <span class="sidebar-gateway-primary">{t("nav.gateway.primaryTag")}</span>
    ) : undefined,
    children: gateways,
  };
}

export function renderSidebarIdentityMenu(params: SidebarIdentityMenuParams): SolidJSX.Element {
  const controls = createMenuControls();
  const reducedMotion = createMediaQuery("(prefers-reduced-motion: reduce)");
  let menu: MenuHandle | undefined;
  let previousContent: (string | null)[] | undefined;
  let previousGap = 0;
  let growth = 0;
  let heightAnimation: Animation | undefined;
  let rowAnimations: Animation[] = [];
  const stopMotion = () => {
    heightAnimation?.cancel();
    heightAnimation = undefined;
    rowAnimations.forEach((animation) => animation.cancel());
    rowAnimations = [];
    if (menu) {
      menu.overlay.surface.style.overflow = "";
    }
  };
  const measureMenu = createLayoutMeasurement(
    () => ({ reduced: reducedMotion(), entries: params.extension?.entries }),
    (state) => {
      if (!menu || !state) {
        return undefined;
      }
      const surface = menu.overlay.surface;
      const rows: Element[] = [];
      const profile = menu.itemElement("command:profile");
      let row = profile?.nextElementSibling;
      for (let i = 0; row && i < (state.entries?.length ?? 0); i++, row = row.nextElementSibling) {
        rows.push(row);
      }
      const gap = () =>
        profile && row
          ? row.getBoundingClientRect().top - profile.getBoundingClientRect().bottom
          : 0;
      const content = rows.map((element) => element.textContent);
      const previous = previousContent;
      const changed = previous !== undefined && content.join("\n") !== previous.join("\n");
      if (!changed) {
        previousContent = content;
        if (state.reduced) {
          stopMotion();
        }
        if (!heightAnimation) {
          previousGap = gap();
        }
        return undefined;
      }
      const remaining = growth * (1 - (heightAnimation?.effect?.getComputedTiming().progress ?? 1));
      const visibleGap = previousGap + remaining;
      stopMotion();
      previousGap = gap();
      const offset = visibleGap - previousGap;
      growth = offset;
      const height = surface.getBoundingClientRect().height;
      const scrolls = surface.scrollHeight > surface.clientHeight + 1;
      const firstChange = content.findIndex((text, index) => text !== previous[index]);
      const changedRows = firstChange < 0 ? [] : rows.slice(firstChange);
      const edgeRows = profile ? [profile, ...rows.slice(0, rows.length - changedRows.length)] : [];
      const edge = edgeRows.at(-1);
      const edgeMargin = edge ? Number.parseFloat(getComputedStyle(edge).marginBottom) : 0;
      const animate = surface.dataset.phase === "open" && !state.reduced;
      previousContent = content;
      return () => {
        if (!animate) {
          return;
        }
        rowAnimations = changedRows.map((element) =>
          element.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: 220,
            delay: 80,
            fill: "backwards",
          }),
        );
        if (!edge || scrolls || Math.abs(offset) < 1) {
          return;
        }
        surface.style.overflow = "hidden";
        const timing = { duration: 240, easing: "cubic-bezier(.2,.8,.2,1)" };
        heightAnimation = surface.animate(
          [{ height: `${height + offset}px` }, { height: `${height}px` }],
          timing,
        );
        rowAnimations.push(
          ...edgeRows.map((element) => element.animate({ zIndex: [1, 1] }, timing)),
          edge.animate({ marginBottom: [`${edgeMargin + offset}px`, `${edgeMargin}px`] }, timing),
        );
        heightAnimation.onfinish = () => {
          heightAnimation = undefined;
          surface.style.overflow = "";
        };
      };
    },
    { targets: () => (menu ? [menu.overlay.surface] : []) },
  );
  onSettled(() => stopMotion);
  const separator = (id: string): MenuEntry => ({
    kind: "content",
    id,
    content: <div class="sidebar-identity-menu__space" aria-hidden="true" />,
  });
  const gatewayTitle: MenuEntry = {
    kind: "content",
    id: "gateway-title",
    content: <MenuHeading label={t("nav.gateway.sectionLabel")} />,
  };
  const appSeparator = separator("app-separator");
  const signOutSeparator = separator("sign-out-separator");
  const gatewaySeparator = separator("gateway-separator");
  const retrySeparator = separator("retry-separator");
  const footerSeparator: MenuEntry = {
    kind: "content",
    id: "footer-separator",
    content: <div class="sidebar-customize-menu__separator" role="separator" />,
  };
  const openclawIdentity = () => params.extension?.identity;
  const profileName = () =>
    openclawIdentity()?.name ??
    params.profileViewer?.name ??
    params.profileViewer?.email ??
    t("nav.owner");
  const avatarUser = createMemo(() => ({
    id: "owner",
    watchedSessions: [],
    ...params.profileViewer,
    name: profileName(),
  }));
  const profileAvatar = (
    <span class="sidebar-identity-menu__avatar" aria-hidden="true">
      {openclawIdentity() ? (
        <span class="sidebar-openclaw-id__initial">{profileName().slice(0, 1).toUpperCase()}</span>
      ) : (
        <openclaw-viewer-avatar prop:user={avatarUser()} variant="footer" />
      )}
    </span>
  );
  const profileEmail = () =>
    openclawIdentity()?.detail ??
    (params.profileViewer?.email && params.profileViewer.email !== profileName()
      ? params.profileViewer.email
      : null);
  const items = createMemo<MenuEntry[]>(() => {
    const help = renderSidebarHelpMenu();
    const gateways = renderIdentityGateways(params.nativeGatewaySnapshot, params.onClose);
    return [
      {
        id: "command:profile",
        label: profileName(),
        class: "sidebar-customize-menu__item sidebar-identity-menu__header",
        icon: profileAvatar,
        content: (
          <span class="sidebar-identity-menu__identity">
            <span class="sidebar-identity-menu__name" title={profileName()}>
              {profileName()}
            </span>
            {profileEmail() ? (
              <span class="sidebar-identity-menu__email" title={profileEmail() ?? undefined}>
                {profileEmail()}
              </span>
            ) : undefined}
          </span>
        ),
      },
      ...(params.extension?.entries ?? []),
      ...(gateways ? [gatewayTitle, gateways, gatewaySeparator] : []),
      ...(!document.documentElement.classList.contains("openclaw-native-macos")
        ? [renderSidebarMenuAction("command:apps", t("agentChip.getApps"), "layoutGrid")]
        : []),
      appSeparator,
      renderSidebarMenuAction("command:settings", t("nav.settings"), "settings", {
        details: (
          <KeyboardShortcut
            class="session-menu__shortcut"
            ariaHidden
            combo={KEYBOARD_SHORTCUT_COMBOS.appearanceSettings}
          />
        ),
      }),
      {
        ...renderSidebarMenuAction("command:updates", titleForRoute("updates"), "download", {
          details: params.updateAvailable ? (
            <span
              class="agent-select__badge sidebar-identity-menu__update-badge"
              aria-hidden="true"
            >
              {t("updates.sidebar.availableBadge")}
            </span>
          ) : undefined,
        }),
        label: params.updateAvailable
          ? `${titleForRoute("updates")}. ${t("updates.sidebar.availableTitle")}`
          : titleForRoute("updates"),
      },
      renderSidebarMenuAction("command:usage", titleForRoute("usage"), "coins"),
      renderSidebarMenuAction("command:debug-overlay", t("debug.overlay.title"), "activity", {
        details: (
          <KeyboardShortcut
            class="session-menu__shortcut"
            ariaHidden
            combo={KEYBOARD_SHORTCUT_COMBOS.debugOverlay}
          />
        ),
      }),
      ...(help ? [help] : []),
      ...(params.canRetryConnection
        ? [
            retrySeparator,
            {
              id: "command:retry-connect",
              label: t("connection.retryNow"),
              class: "sidebar-customize-menu__item sidebar-identity-menu__retry",
              content: <span class="sidebar-customize-menu__text">{t("connection.retryNow")}</span>,
            },
          ]
        : []),
      ...(params.extension?.signOut.length ? [signOutSeparator, ...params.extension.signOut] : []),
      footerSeparator,
      {
        kind: "group",
        id: "footer",
        class: "sidebar-identity-menu__footer",
        items: [
          {
            id: "command:about",
            label: t("aboutPage.artifactDetails"),
            render: (menuAttributes) => (
              <SidebarBuildChip
                variant="identity"
                basePath={params.basePath}
                gatewayVersion={params.gatewayVersion}
                menuAttributes={menuAttributes}
                copyButtonRef={controls.ref()}
              />
            ),
          },
          {
            id: "command:theme",
            label: t("common.colorMode"),
            closeOnSelect: false,
            render: (menuAttributes) => (
              <span class="sidebar-mode-switch">
                <ThemeModeToggle
                  mode={params.themeMode}
                  menuAttributes={menuAttributes}
                  onChange={params.onThemeChange}
                />
              </span>
            ),
          },
        ],
      },
    ];
  });
  return (
    <SidebarDropdown
      ref={(handle) => {
        menu = handle;
        measureMenu();
      }}
      onAfterShow={() => measureMenu()}
      controls={controls}
      class="sidebar-customize-menu sidebar-identity-menu"
      position={params.position}
      anchor={params.anchor}
      label={t("profilePage.identity.menuLabel")}
      panelStyle={{ "--sidebar-identity-menu-min-width": `${params.triggerWidth}px` }}
      items={items()}
      onClose={params.onClose}
      onSelect={(value) => {
        if (value === "command:theme") {
          return;
        }
        if (params.extension?.onSelect(value)) {
          return;
        }
        params.onClose(false);
        if (selectSidebarHelpLink(value)) {
          return;
        }
        const capability = nativeGatewaysCapability();
        if (value.startsWith("gateway:")) {
          const id = decodeURIComponent(value.slice("gateway:".length));
          if (id !== capability?.snapshot?.currentId) {
            capability?.select(id);
          }
          return;
        }
        switch (value) {
          case `${COMMAND_VALUE_PREFIX}gateway-set-primary`: {
            const current = capability?.snapshot?.gateways.find(
              (gateway) => gateway.id === capability.snapshot?.currentId,
            );
            if (current?.canPromote) {
              capability?.setPrimary(current.id);
            }
            break;
          }
          case `${COMMAND_VALUE_PREFIX}gateway-settings`:
            capability?.openSettings();
            break;
          case `${COMMAND_VALUE_PREFIX}about`:
            params.onNavigate("about");
            break;
          case `${COMMAND_VALUE_PREFIX}profile`:
            params.onNavigate("profile", { hash: "#settings-profile-identity" });
            break;
          case `${COMMAND_VALUE_PREFIX}settings`:
            params.onNavigate(DEFAULT_SETTINGS_ROUTE);
            break;
          case `${COMMAND_VALUE_PREFIX}updates`:
            params.onNavigate("updates");
            break;
          case `${COMMAND_VALUE_PREFIX}usage`:
            params.onNavigate("usage");
            break;
          case `${COMMAND_VALUE_PREFIX}apps`:
            params.onNavigate("apps");
            break;
          case `${COMMAND_VALUE_PREFIX}debug-overlay`:
            requestDebugOverlayToggle();
            break;
          case `${COMMAND_VALUE_PREFIX}retry-connect`:
            params.onRetryConnect?.();
            break;
        }
      }}
    />
  );
}

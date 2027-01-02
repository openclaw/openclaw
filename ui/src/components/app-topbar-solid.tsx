import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type { ControlUiEnvironment } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { beginNativeWindowDrag } from "../app/native-window-drag.ts";
import { controlUiPublicAssetPath } from "../app/public-assets.ts";
import type { GatewayStatus as GatewayStatusKind } from "../lib/gateway-status.ts";
import { KEYBOARD_SHORTCUT_COMBOS } from "../lib/keyboard-shortcut-contract.ts";
import { elementRef } from "../lib/reactive/element-ref.ts";
import { t } from "../lib/reactive/i18n.ts";
import { defineSolidBridge } from "../lib/solid-bridge.ts";
import type { GatewayStatusProps } from "./gateway-status.ts";
import { GatewayWordmarkText } from "./solid/gateway-connection-view.tsx";
import { GatewayStatus } from "./solid/gateway-status.tsx";
import { Icon } from "./solid/icon.tsx";
import { Kbd, ShortcutHint, ShortcutText } from "./solid/kbd.tsx";
import { MobileHeaderNotice } from "./solid/mobile-header-notice.tsx";
import { MobileNavToggle } from "./solid/mobile-nav-toggle.tsx";
import "./tooltip.ts";

type Props = {
  navDrawerOpen: boolean;
  gatewayStatus?: GatewayStatusProps | null;
  newSessionAction: (() => JSX.Element) | undefined;
  resourceBasePath: string;
  environment: ControlUiEnvironment | null;
  onToggleDrawer: ((trigger: HTMLElement) => void) | undefined;
  onOpenPalette: (() => void) | undefined;
  floating: boolean;
  navigationLocked?: boolean;
  onBack: (() => void) | undefined;
  pageTitle: string;
  pageActionsLabel?: string;
  registerPageActions: ((slot: HTMLElement) => () => void) | undefined;
};

defineSolidBridge<Props>(
  "openclaw-app-topbar",
  (props, host) => {
    host.style.display = "contents";
    const floatingNotice = () =>
      props.floating && props.gatewayStatus?.kind && props.gatewayStatus.kind !== "connected"
        ? props.gatewayStatus
        : undefined;
    return (
      <header
        class={[
          "topbar",
          {
            "topbar--floating": props.floating,
            "topbar--navigation-locked": props.floating && props.navigationLocked,
          },
        ]}
      >
        <div class="topnav-shell">
          <Show
            when={props.floating && props.onBack}
            fallback={
              <openclaw-tooltip>
                <span slot="content">
                  <ShortcutHint
                    label={props.navDrawerOpen ? t("nav.collapse") : t("nav.expand")}
                    combo={KEYBOARD_SHORTCUT_COMBOS.toggleSidebar}
                  />
                </span>
                <MobileNavToggle
                  class="topbar-nav-toggle"
                  open={props.navDrawerOpen}
                  status={props.floating ? undefined : props.gatewayStatus?.kind}
                  onToggle={(trigger) => props.onToggleDrawer?.(trigger)}
                />
              </openclaw-tooltip>
            }
          >
            <button
              type="button"
              class="mobile-nav-toggle topbar-nav-toggle topbar-back"
              aria-label={t("common.back")}
              onClick={() => props.onBack?.()}
            >
              <Icon name="chevronLeft" />
            </button>
          </Show>
          <div class="topnav-shell__content" onMouseDown={beginNativeWindowDrag}>
            <Show
              when={!props.floating}
              fallback={
                <>
                  <Show
                    when={props.navigationLocked}
                    fallback={
                      <Show when={props.pageTitle} keyed>
                        {(title) => (
                          <span class="topbar-page-title">
                            {title}
                            <Show when={props.pageActionsLabel}>
                              <small class="muted text-ellipsis" aria-hidden="true">
                                {props.pageActionsLabel}
                              </small>
                            </Show>
                          </span>
                        )}
                      </Show>
                    }
                  >
                    <span class="topbar-connection-brand">
                      <GatewayWordmarkText
                        class="topbar-connection-brand__light"
                        fill="#20242A"
                        label={t("connection.workspace.header")}
                      />
                      <GatewayWordmarkText
                        class="topbar-connection-brand__dark"
                        fill="#F6F7F9"
                        label={t("connection.workspace.header")}
                      />
                    </span>
                  </Show>
                </>
              }
            >
              <Show when={props.gatewayStatus?.kind && props.gatewayStatus.kind !== "connected"}>
                <div class="mobile-connection-status">
                  <GatewayStatus {...props.gatewayStatus!} />
                </div>
              </Show>
              <div class="topbar-brand" aria-label="OpenClaw">
                <img
                  class="topbar-brand__logo"
                  src={controlUiPublicAssetPath("apple-touch-icon.png", props.resourceBasePath)}
                  loading="lazy"
                  alt=""
                  aria-hidden="true"
                />
                <span class="topbar-brand__title">OpenClaw</span>
                <Show when={props.environment}>
                  {(environment) => (
                    <span class="control-ui-environment-pill">{environment().label}</span>
                  )}
                </Show>
              </div>
            </Show>
          </div>
          <div class="topnav-shell__actions">
            <Show when={props.floating}>
              <div
                ref={elementRef((slot: HTMLElement) => props.registerPageActions?.(slot))}
                class="topnav-shell__page-actions"
                role={props.pageActionsLabel ? "group" : undefined}
                aria-label={props.pageActionsLabel}
              />
            </Show>
            {props.newSessionAction?.()}
            <openclaw-tooltip prop:content={t("chat.commandPaletteTitle")}>
              <span slot="content">
                <ShortcutText
                  fallback={t("chat.openCommandPalette")}
                  text={t("chat.commandPaletteTitle").replace("⌘K", "{shortcut}")}
                  shortcut={() => <Kbd keys={["⌘", "K"]} inline />}
                />
              </span>
              <button
                class="topbar-search"
                onClick={() => props.onOpenPalette?.()}
                aria-label={t("chat.openCommandPalette")}
              >
                <Icon name="search" />
              </button>
            </openclaw-tooltip>
          </div>
        </div>
        {}
        <Show when={floatingNotice()}>
          {(status) => (
            <MobileHeaderNotice
              notice={{
                kind: "gateway",
                // SAFETY: floatingNotice filters out connected and empty statuses.
                status: status().kind as GatewayStatusKind,
                onRetry: status().onRetry,
              }}
            />
          )}
        </Show>
      </header>
    );
  },
  {
    properties: {
      navDrawerOpen: { default: false, attribute: false },
      gatewayStatus: { default: null, attribute: false },
      newSessionAction: { default: undefined, attribute: false },
      resourceBasePath: { default: "", attribute: false },
      environment: { default: null, attribute: false },
      onToggleDrawer: { default: undefined, attribute: false },
      onOpenPalette: { default: undefined, attribute: false },
      floating: { default: false, attribute: false },
      navigationLocked: { default: false, attribute: false },
      onBack: { default: undefined, attribute: false },
      pageActionsLabel: { default: undefined, attribute: false },
      pageTitle: { default: "", attribute: false },
      registerPageActions: { default: undefined, attribute: false },
    },
  },
);

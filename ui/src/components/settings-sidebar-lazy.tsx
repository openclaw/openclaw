import { createSignal, Errored, lazy, Loading, Show } from "solid-js";
import { titleForRoute } from "../app-navigation.ts";
import { nativeEmbedHost } from "../app/native-web-chrome.ts";
import { beginNativeWindowDragFromTopInset } from "../app/native-window-drag.ts";
import { t } from "../lib/reactive/i18n.ts";
import type { SettingsSidebarProps } from "./settings-sidebar.tsx";
import { GatewayStatus } from "./solid/gateway-status.tsx";
import { IconButton } from "./solid/icon-button.tsx";

const SettingsSidebar = lazy(() => import("./settings-sidebar-shell.tsx"), {
  export: "ShellSettingsSidebar",
});
const SettingsFeedback = lazy(() => import("./settings-sidebar-shell.tsx"), {
  export: "ShellSettingsFeedback",
});
export type SettingsSidebarFallbackProps = Pick<
  SettingsSidebarProps,
  | "presentation"
  | "activeRouteId"
  | "pluginTabs"
  | "activePluginTab"
  | "embeddedPluginTitle"
  | "connectionStatus"
  | "footerStatus"
  | "onExit"
  | "onEscape"
  | "nativeDeviceSettings"
> & { canAdmin: boolean };

export function LazySettingsFeedback(
  props: Parameters<typeof import("./settings-sidebar-shell.tsx").ShellSettingsFeedback>[0],
) {
  return (
    <Errored fallback={null}>
      <Loading fallback={null}>
        <SettingsFeedback host={props.host} />
      </Loading>
    </Errored>
  );
}

export function LazySettingsSidebar(
  props: Parameters<typeof import("./settings-sidebar-shell.tsx").ShellSettingsSidebar>[0],
) {
  const [attempt, setAttempt] = createSignal(0);
  return (
    <Loading
      on={attempt()}
      fallback={<SettingsSidebarFallback sidebarProps={props.sidebarProps} failed={false} />}
    >
      <Errored
        fallback={(_error, reset) => (
          <SettingsSidebarFallback
            sidebarProps={props.sidebarProps}
            failed={true}
            retry={() => {
              setAttempt((value) => value + 1);
              reset();
            }}
          />
        )}
      >
        <SettingsSidebar host={props.host} sidebarProps={props.sidebarProps} />
      </Errored>
    </Loading>
  );
}

function SettingsSidebarFallback(props: {
  sidebarProps: SettingsSidebarFallbackProps;
  failed: boolean;
  retry?: () => void;
}) {
  const hostNamesPage = nativeEmbedHost()?.platform === "android";
  return (
    <>
      <Show
        when={
          props.sidebarProps.presentation !== "embed-list" &&
          props.sidebarProps.presentation !== "embed-page"
        }
        fallback={
          <section
            class={
              props.sidebarProps.presentation === "embed-list"
                ? "settings-embed-list"
                : "native-embed-header"
            }
            aria-busy={props.failed ? "false" : "true"}
          >
            <Show when={!hostNamesPage && props.sidebarProps.presentation === "embed-page"}>
              <button
                class="native-embed-header__back btn btn--ghost"
                type="button"
                onClick={() => props.sidebarProps.onExit()}
              >
                {t("common.back")}
              </button>
            </Show>
            <Show when={!hostNamesPage}>
              <h1 class="page-title">
                {props.sidebarProps.presentation === "embed-list"
                  ? t("nav.settings")
                  : (props.sidebarProps.embeddedPluginTitle ??
                    titleForRoute(props.sidebarProps.activeRouteId, t))}
              </h1>
            </Show>
            <p role={props.failed ? "alert" : "status"}>
              {t(props.failed ? "nav.settingsLoadFailed" : "common.loading")}
            </p>
            <Show when={props.failed}>
              <button class="btn" onClick={() => props.retry?.()}>
                {t("common.retry")}
              </button>
            </Show>
          </section>
        }
      >
        <aside class="settings-sidebar" aria-busy={props.failed ? undefined : "true"}>
          <header class="settings-sidebar__header" onMouseDown={beginNativeWindowDragFromTopInset}>
            <IconButton
              class="settings-sidebar__back"
              icon="arrowLeft"
              label={t("nav.exitSettings")}
              onClick={() => props.sidebarProps.onExit()}
            />
            <h1 class="settings-sidebar__title">{t("nav.settings")}</h1>
            <div
              class="settings-sidebar__agent settings-sidebar__agent--header"
              aria-hidden="true"
            />
          </header>
          <Show
            when={props.failed}
            fallback={
              <div class="settings-sidebar__search" role="status" aria-label={t("common.loading")}>
                <span class="settings-sidebar__loading-search" />
              </div>
            }
          >
            <div class="settings-sidebar__empty" role="alert">
              {t("nav.settingsLoadFailed")}
              <button class="btn btn--sm" type="button" onClick={() => props.retry?.()}>
                {t("common.retry")}
              </button>
            </div>
          </Show>
        </aside>
      </Show>
      <Show when={props.sidebarProps.presentation === "sidebar" && props.sidebarProps.footerStatus}>
        {(status) => <SidebarStatusFallback status={status()} />}
      </Show>
    </>
  );
}

export function SidebarStatusFallback(props: {
  status: NonNullable<SettingsSidebarFallbackProps["footerStatus"]>;
}) {
  return (
    <aside class="sidebar">
      <div class="sidebar-shell">
        <div class="sidebar-shell__content" />
        <div class="sidebar-shell__footer">
          <GatewayStatus {...props.status} row />
        </div>
      </div>
    </aside>
  );
}

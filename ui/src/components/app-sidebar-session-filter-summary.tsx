import { lazy, Show } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import { SidebarPanelFilter } from "./app-sidebar-panel-headers.tsx";
import { SidebarNewSessionAction } from "./app-sidebar-render.tsx";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { SidebarCollapseToggle } from "./sidebar-collapse-toggle.tsx";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";

const SidebarOwnerPicker = lazy(() => import("./sidebar-owner-picker.tsx"));

export function countSidebarSessionFilters(host: Pick<SessionListHost, "sessionsStatusFilter">) {
  return Number(host.sessionsStatusFilter !== "active");
}

export function renderSessionListToolbar(
  host: SessionListHost & { readonly onToggleSidebar?: (() => void) | undefined },
) {
  const statusLabel = () =>
    host.sessionsStatusFilter === "active"
      ? t("common.active")
      : t(`sessionsView.${host.sessionsStatusFilter}`);
  return (
    <>
      <SidebarViewBoundary
        fallback={<span class="sidebar-panel-header__title">{t("chat.sidebar.threads")}</span>}
      >
        <Show
          when={
            host.sessionOwnerFilterPending ||
            (host.sessionOwnershipVisibility.filters && host.sessionOwnerOptions.length > 0) ||
            host.sessionOwnerFilterId !== null ||
            host.sessionInvolvingMeFilterActive
          }
          fallback={<span class="sidebar-panel-header__title">{t("chat.sidebar.threads")}</span>}
        >
          <SidebarOwnerPicker host={host} />
        </Show>
      </SidebarViewBoundary>
      <SidebarPanelFilter
        menus={host.sidebarMenus}
        menu="sessionSort"
        filtered={countSidebarSessionFilters(host) > 0}
        title={t("chat.sidebar.sortSessions")}
        label={`${t("chat.sidebar.sortSessions")} · ${statusLabel()}`}
        description={`${t("sessionsView.status")}: ${statusLabel()}`}
      />
      <SidebarCollapseToggle onToggle={() => host.onToggleSidebar?.()} />
      <SidebarNewSessionAction
        host={host}
        class="sidebar-session-toolbar__button sidebar-new-session"
      />
    </>
  );
}
export function renderSessionListError(host: Pick<SessionListHost, "sessionData">) {
  return host.sessionData.sessionListError ? (
    <InlineAlert
      tone="danger"
      class="sidebar-session-error"
      data-sidebar-session-error=""
      onDismiss={() => host.sessionData.dismissSessionListError()}
      dismissLabel={t("chat.actions.dismissError")}
    >
      {host.sessionData.sessionListError}
    </InlineAlert>
  ) : undefined;
}

export function renderPersonalSessionEmpty(
  host: Pick<
    SessionListHost,
    "sessionsStatusFilter" | "sessionOwnerFilterActive" | "sessionInvolvingMeFilterActive"
  >,
  empty: boolean,
  settled: boolean,
) {
  return empty &&
    settled &&
    host.sessionsStatusFilter === "active" &&
    (host.sessionOwnerFilterActive || host.sessionInvolvingMeFilterActive) ? (
    <span class="sidebar-session-empty-hint">{t("chat.sidebar.noActiveSessionsForFilter")}</span>
  ) : undefined;
}

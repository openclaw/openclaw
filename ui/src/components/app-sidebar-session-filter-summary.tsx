import { createMemo, lazy, Show } from "solid-js";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { t } from "../lib/reactive/i18n.ts";
import { SidebarPanelFilter } from "./app-sidebar-panel-headers.tsx";
import { SidebarNewSessionAction } from "./app-sidebar-render.tsx";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { SidebarCollapseToggle } from "./sidebar-collapse-toggle.tsx";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
import { Icon } from "./solid/icon.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import { renderSessionOwnerAvatar } from "./solid/session-presentation.tsx";

const OwnerPicker = lazy(() => import("./sidebar-owner-picker.tsx"));

function SidebarOwnerPicker(props: { host: SessionListHost }) {
  let openOnLoad = false;
  const owners = createMemo(() => {
    const options = props.host.sessionOwnerOptions;
    return props.host.sessionOwnershipVisibility.filters ? options : [];
  });
  const ownerId = () => props.host.sessionOwnerFilterId;
  const selfId = () => props.host.sidebarSnapshot?.footer?.id ?? props.host.sessionOwnerSelfId;
  const label = () =>
    props.host.sessionOwnerFilterPending
      ? t("chat.sidebar.mySessions")
      : props.host.sessionInvolvingMeFilterActive
        ? t("sessionsView.involvingMe")
        : ownerId() && ownerId() === selfId()
          ? t("chat.sidebar.mySessions")
          : ownerId()
            ? (owners().find((entry) => entry.id === ownerId())?.label ?? ownerId()!)
            : t("sessionsView.allOwners");
  const selectedOwner = () =>
    !props.host.sessionOwnerFilterPending && !props.host.sessionInvolvingMeFilterActive
      ? owners().find((entry) => entry.id === ownerId())
      : undefined;
  return (
    <Show
      when={
        props.host.sessionOwnerFilterPending ||
        owners().length > 0 ||
        ownerId() !== null ||
        props.host.sessionInvolvingMeFilterActive
      }
      fallback={<span class="sidebar-panel-header__title">{t("chat.sidebar.threads")}</span>}
    >
      <SidebarViewBoundary
        fallback={
          <span
            class={[
              "sidebar-session-owner-filter",
              { "picker-select--sheet": isMobileNavLayout() },
            ]}
          >
            <button
              type="button"
              class="picker-select__trigger"
              disabled={Boolean(props.host.sidebarSnapshot)}
              aria-label={`${t("sessionsView.owners")}: ${label()}`}
              aria-haspopup="listbox"
              aria-expanded="false"
              onClick={() => (openOnLoad = true)}
              onBlur={(event) => {
                if (event.relatedTarget) {
                  openOnLoad = false;
                }
              }}
            >
              <Show when={selectedOwner()}>
                {(owner) => (
                  <span class="picker-select__leading">{renderSessionOwnerAvatar(owner())}</span>
                )}
              </Show>
              <span class="picker-select__copy">
                <span class="picker-select__label">{label()}</span>
              </span>
              <span class="picker-select__chevron" aria-hidden="true">
                <Icon name={isMobileNavLayout() ? "chevronRight" : "chevronDown"} />
              </span>
            </button>
          </span>
        }
      >
        <OwnerPicker
          host={props.host}
          owners={owners()}
          selfId={selfId()}
          label={label()}
          focusRef={({ trigger }) => {
            if (openOnLoad) {
              openOnLoad = false;
              trigger.click();
            }
          }}
        />
      </SidebarViewBoundary>
    </Show>
  );
}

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
      <SidebarOwnerPicker host={host} />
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

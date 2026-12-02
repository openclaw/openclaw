import { createMemo, createSignal, lazy, onSettled, Show } from "solid-js";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { sessionParticipantIdentityKey } from "../lib/chat/sender-label.ts";
import { getLocale, t } from "../lib/reactive/i18n.ts";
import { SidebarPanelFilter } from "./app-sidebar-panel-headers.tsx";
import { SidebarNewSessionAction } from "./app-sidebar-render.tsx";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import {
  pickerKeyboardIntent,
  pickerTriggerAttributes,
  PickerTriggerContent,
} from "./select-picker-trigger.tsx";
import type { PickerOpenIntent, PickerOption, PickerParams } from "./select-picker-types.ts";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import { renderSessionOwnerAvatar } from "./solid/session-presentation.tsx";

const OwnerPicker = lazy(() => import("./solid/select-picker.tsx"), { export: "Picker" });

function OwnerFilterControl(props: { params: PickerParams<PickerOption> }) {
  const [interactive, setInteractive] = createSignal(false);
  const selected = () => props.params.options.find((option) => option.value === props.params.value);
  let opening: HTMLButtonElement | undefined;
  let intent: PickerOpenIntent = {};
  onSettled(() => {
    // An unavailable menu must not replace the Sessions header before it is opened.
    void OwnerPicker.preload().catch(() => {});
  });
  function activate(button: HTMLButtonElement, next: PickerOpenIntent = {}) {
    if (opening === button) {
      if (next.query) intent.query = (intent.query ?? "") + next.query;
      return;
    }
    opening = button;
    intent = next;
    const mount = () => {
      if (opening === button && button.isConnected) {
        setInteractive(true);
      }
    };
    void OwnerPicker.preload().then(mount, mount);
  }
  return (
    <Show
      when={interactive()}
      fallback={
        <span
          data-chat-autotype-exempt
          class={[
            "settings-select picker-select sidebar-session-owner-filter",
            { "picker-select--sheet": props.params.sheet },
          ]}
        >
          <PickerTriggerContent
            params={props.params}
            selected={selected}
            attributes={() => ({
              ...pickerTriggerAttributes(props.params, selected()),
              onClick: (event) => activate(event.currentTarget),
              onBlur: () => (opening = undefined),
              onKeyDown: (event) => {
                if (event.key === "Escape") {
                  opening = undefined;
                  return;
                }
                const next = pickerKeyboardIntent(event);
                if (next) {
                  event.preventDefault();
                  event.stopPropagation();
                  activate(event.currentTarget, next);
                }
              },
            })}
          />
        </span>
      }
    >
      <SidebarViewBoundary>
        <OwnerPicker
          {...props.params}
          class="sidebar-session-owner-filter"
          focusRef={({ trigger, open }) => {
            trigger.focus({ preventScroll: true });
            open(intent);
          }}
        />
      </SidebarViewBoundary>
    </Show>
  );
}

/** The Sessions title owns the sidebar owner choice. */
function SidebarOwnerPicker(props: { host: SessionListHost }) {
  const owners = createMemo(() => {
    // The row projection resolves the owner facet before its visibility is read.
    const options = props.host.sessionOwnerOptions;
    return props.host.sessionOwnershipVisibility.filters ? options : [];
  });
  const ownerId = () => props.host.sessionOwnerFilterId;
  const selfId = () =>
    props.host.sidebarSnapshot?.footer?.id ??
    (props.host.sessionDataContext
      ? gatewayPresentationScope(props.host.sessionDataContext.gateway).displayUser?.id
      : undefined);
  const label = () =>
    props.host.sessionInvolvingMeFilterActive
      ? t("sessionsView.involvingMe")
      : ownerId() && ownerId() === selfId()
        ? t("chat.sidebar.mySessions")
        : ownerId()
          ? (owners().find((entry) => entry.id === ownerId())?.label ?? ownerId()!)
          : t("sessionsView.allOwners");
  const options = () => [
    { value: "all", label: t("sessionsView.allOwners") },
    { value: "involving-me", label: t("sessionsView.involvingMe") },
    ...owners().map((entry) => ({
      value: `owner:${entry.id}`,
      label: entry.id === selfId() ? t("chat.sidebar.mySessions") : (entry.label ?? entry.id),
    })),
    ...(ownerId() && !owners().some((entry) => entry.id === ownerId())
      ? [{ value: `owner:${ownerId()}`, label: label() }]
      : []),
  ];
  const picker = createMemo(
    () => {
      // Leading content belongs to these compared picker facts, not the live sidebar revision.
      const staticOwners = owners();
      return {
        keys: [
          ownerId(),
          selfId(),
          props.host.sessionInvolvingMeFilterActive,
          Boolean(props.host.sidebarSnapshot),
          isMobileNavLayout(),
          getLocale(),
          ...staticOwners.flatMap((entry) => [
            entry.id,
            entry.label,
            entry.avatarUrl,
            entry.identity ? sessionParticipantIdentityKey(entry.identity) : null,
          ]),
        ],
        params: {
          id: "sidebar-session-owner-title",
          label: t("sessionsView.owners"),
          value: props.host.sessionInvolvingMeFilterActive
            ? "involving-me"
            : ownerId()
              ? `owner:${ownerId()}`
              : "all",
          disabled: Boolean(props.host.sidebarSnapshot),
          searchable: "always" as const,
          sheet: isMobileNavLayout(),
          showOptionTooltips: false,
          renderLeading: (option: { value: string }) => {
            const owner = staticOwners.find((entry) => `owner:${entry.id}` === option.value);
            return owner ? renderSessionOwnerAvatar(owner) : undefined;
          },
          options: options(),
          onChange: (value: string) =>
            props.host.setSessionOwnerFilter(
              value.startsWith("owner:") ? value.slice("owner:".length) : null,
              value === "involving-me",
            ),
        },
      };
    },
    {
      equals: (previous, next) =>
        previous.keys.length === next.keys.length &&
        previous.keys.every((value, index) => value === next.keys[index]),
    },
  );
  return (
    <Show
      when={owners().length > 0 || ownerId() !== null || props.host.sessionInvolvingMeFilterActive}
      fallback={<span class="sidebar-panel-header__title">{t("chat.sidebar.threads")}</span>}
    >
      <OwnerFilterControl params={picker().params} />
    </Show>
  );
}

/** Only the panel's Status choice contributes to its filter indicator. */
export function countSidebarSessionFilters(host: Pick<SessionListHost, "sessionsStatusFilter">) {
  return Number(host.sessionsStatusFilter !== "active");
}

export function renderSessionListToolbar(host: SessionListHost) {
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

/** Each list supplies settlement from its own request owner, not its sibling's cache. */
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

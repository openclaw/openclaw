import { createMemo, lazy, Show } from "solid-js";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { sessionParticipantIdentityKey } from "../lib/chat/sender-label.ts";
import { getLocale, t } from "../lib/reactive/i18n.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
import { Icon } from "./solid/icon.tsx";
import { renderSessionOwnerAvatar } from "./solid/session-presentation.tsx";

const OwnerPicker = lazy(() => import("./solid/select-picker.tsx"), { export: "Picker" });

export default function SidebarOwnerPicker(props: { host: SessionListHost }) {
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
  const options = () => [
    ...(props.host.sessionOwnerFilterPending
      ? [{ value: "self", label: t("chat.sidebar.mySessions") }]
      : []),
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
      const staticOwners = owners();
      return {
        keys: [
          ownerId(),
          selfId(),
          props.host.sessionInvolvingMeFilterActive,
          props.host.sessionOwnerFilterPending,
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
          class: "sidebar-session-owner-filter",
          label: t("sessionsView.owners"),
          value: props.host.sessionOwnerFilterPending
            ? "self"
            : props.host.sessionInvolvingMeFilterActive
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
          onChange: (value: string) => {
            if (value !== "self") {
              props.host.setSessionOwnerFilter(
                value.startsWith("owner:") ? value.slice("owner:".length) : null,
                value === "involving-me",
              );
            }
          },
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
    <SidebarViewBoundary
      fallback={
        <span
          class={[
            "sidebar-session-owner-filter",
            { "picker-select--sheet": picker().params.sheet },
          ]}
        >
          <button
            type="button"
            class="picker-select__trigger"
            disabled={picker().params.disabled}
            aria-label={`${picker().params.label}: ${label()}`}
            aria-haspopup="listbox"
            aria-expanded="false"
            onClick={() => (openOnLoad = true)}
            onBlur={(event) => {
              if (event.relatedTarget) {
                openOnLoad = false;
              }
            }}
          >
            <Show when={picker().params.renderLeading({ value: picker().params.value })}>
              {(avatar) => <span class="picker-select__leading">{avatar()}</span>}
            </Show>
            <span class="picker-select__copy">
              <span class="picker-select__label">{label()}</span>
            </span>
            <span class="picker-select__chevron" aria-hidden="true">
              <Icon name={picker().params.sheet ? "chevronRight" : "chevronDown"} />
            </span>
          </button>
        </span>
      }
    >
      <OwnerPicker
        {...picker().params}
        focusRef={({ trigger }) => {
          if (openOnLoad) {
            openOnLoad = false;
            trigger.click();
          }
        }}
      />
    </SidebarViewBoundary>
  );
}

import { createMemo } from "solid-js";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { sessionParticipantIdentityKey } from "../lib/chat/sender-label.ts";
import { getLocale, t } from "../lib/reactive/i18n.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import type { PickerFocusHandle } from "./select-picker-types.ts";
import { Picker } from "./solid/select-picker.tsx";
import { renderSessionOwnerAvatar } from "./solid/session-presentation.tsx";
export default function SidebarOwnerPicker(props: {
  host: SessionListHost;
  owners: SessionListHost["sessionOwnerOptions"];
  selfId: string | null | undefined;
  label: string;
  focusRef: (handle: PickerFocusHandle) => void;
}) {
  const options = () => [
    ...(props.host.sessionOwnerFilterPending
      ? [{ value: "self", label: t("chat.sidebar.mySessions") }]
      : []),
    { value: "all", label: t("sessionsView.allOwners") },
    { value: "involving-me", label: t("sessionsView.involvingMe") },
    ...props.owners.map((entry) => ({
      value: `owner:${entry.id}`,
      label: entry.id === props.selfId ? t("chat.sidebar.mySessions") : (entry.label ?? entry.id),
    })),
    ...(props.host.sessionOwnerFilterId &&
    !props.owners.some((entry) => entry.id === props.host.sessionOwnerFilterId)
      ? [{ value: `owner:${props.host.sessionOwnerFilterId}`, label: props.label }]
      : []),
  ];
  const picker = createMemo(
    () => {
      const staticOwners = props.owners;
      return {
        keys: [
          props.host.sessionOwnerFilterId,
          props.selfId,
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
              : props.host.sessionOwnerFilterId
                ? `owner:${props.host.sessionOwnerFilterId}`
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
  return <Picker {...picker().params} focusRef={props.focusRef} />;
}

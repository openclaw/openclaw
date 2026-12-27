import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { registerSessionMenuEnglish } from "../i18n/locales/en-session-menu.ts";
import { t } from "../lib/reactive/i18n.ts";
import { renderSidebarSectionFilterMenu } from "./app-sidebar-section-filter.tsx";
import type { SidebarMenusOwner } from "./sidebar-menus-types.ts";
import type { SidebarMenus } from "./sidebar-menus.tsx";

registerSessionMenuEnglish();

const SORT_OPTIONS = [
  { value: "presence", labelKey: "presence.filters.presence" },
  { value: "running", labelKey: "presence.filters.running" },
  { value: "open", labelKey: "presence.filters.total" },
  { value: "name", labelKey: "presence.filters.name" },
] as const;

export function renderSidebarPeopleFilterMenuForMenus(
  menus: SidebarMenus,
  host: SidebarMenusOwner,
) {
  const people = () => host.people;
  return renderSidebarSectionFilterMenu(menus, "peopleFilter", {
    get label() {
      return t("presence.filters.label");
    },
    get resetLabel() {
      return t("presence.filters.reset");
    },
    resetId: "sidebar-people-reset",
    filtered: () =>
      people().statusFilter !== "all" ||
      people().sortMode !== "presence" ||
      people().presenceFilter !== "online",
    onReset: () => {
      people().resetView();
      if (!isMobileNavLayout()) {
        people().set("presenceFilter", "online");
      }
    },
    pickers: () => [
      {
        id: "sidebar-people-presence",
        label: t("presence.usersTitle"),
        value: people().presenceFilter,
        options: [
          { value: "online", label: t("presence.rosterTitle") },
          { value: "all", label: t("presence.allUsers") },
        ],
        onChange: (value) => {
          if (value === "all" || value === "online") {
            people().set("presenceFilter", value);
          }
        },
      },
      {
        id: "sidebar-people-status",
        label: t("sessionsView.status"),
        value: people().statusFilter,
        options: [
          { value: "all", label: t("sessionsView.all") },
          { value: "running", label: t("common.running") },
        ],
        onChange: (value) => {
          if (value === "all" || value === "running") {
            people().set("statusFilter", value);
          }
        },
      },
      {
        id: "sidebar-people-sort",
        label: t("chat.sidebar.sortBy"),
        value: people().sortMode,
        options: SORT_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) })),
        onChange: (value) => {
          const option = SORT_OPTIONS.find((entry) => entry.value === value);
          if (option) {
            people().set("sortMode", option.value);
          }
        },
      },
    ],
  });
}

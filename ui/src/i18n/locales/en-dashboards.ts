import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enDashboards = {
  dashboardsPage: {
    emptyTitle: "No dashboards yet",
    emptyDescription: "Ask your agent to make a dashboard in any conversation.",
    newSession: "New session",
    loadError: "Couldn’t load dashboards. Try again. {error}",
    running: "Updating now",
    you: "You",
    updatedLabel: "Updated",
    updatedUnknown: "Update time unknown",
    searchLabel: "Search dashboards",
    searchPlaceholder: "Search dashboards…",
    closeSearch: "Close search",
    filterByAuthor: "Filter by author",
    filterAuthors: "Filter authors…",
    clearAuthors: "Clear",
    noAuthorsMatch: "No authors match “{query}”",
    authorIs: "Author is",
    authorCount: "{count} authors",
    removeAuthorFilter: "Remove author filter",
    display: "Display",
    viewGrid: "Grid",
    viewList: "List",
    ordering: "Ordering",
    grouping: "Grouping",
    groupNone: "No grouping",
    groupUpdated: "Last updated",
    groupAuthor: "Author",
    groupToday: "Today",
    groupThisWeek: "This week",
    groupEarlier: "Earlier",
    sortUpdated: "Recently updated",
    sortTitle: "Title A–Z",
    noResultsTitle: "No dashboards match your search.",
    noResultsDescription: "Try another search or author.",
    actions: "Dashboard actions",
    pinnedInBrowser: "Pinned to the sidebar in this browser",
    pinToSidebar: "Pin to the sidebar",
    unpinFromSidebar: "Unpin from the sidebar",
  },
} satisfies TranslationMap;

export const registerDashboardsEnglish = Object.assign(
  () => {
    Object.assign(en.dashboardsPage, enDashboards.dashboardsPage);
  },
  { catalog: enDashboards },
);

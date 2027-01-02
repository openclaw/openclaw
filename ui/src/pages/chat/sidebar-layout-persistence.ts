import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeSidebarLayout } from "./sidebar-layout-normalize.ts";
import { closeSlot, type SidebarLayout } from "./sidebar-layout.ts";

export type SidebarSessionLayouts = Record<string, SidebarLayout>;
export type SidebarSessionActivePanels = Record<string, string>;

const MAX_SIDEBAR_SESSION_LAYOUTS = 500;

export function normalizeSidebarSessionLayouts(value: unknown): SidebarSessionLayouts {
  const layouts: SidebarSessionLayouts = {};
  for (const [sessionKey, rawLayout] of Object.entries(asNonArrayRecord(value)).slice(
    -MAX_SIDEBAR_SESSION_LAYOUTS,
  )) {
    const key = sessionKey.trim();
    if (!key) {
      continue;
    }
    layouts[key] = normalizeSidebarLayout(rawLayout);
  }
  return layouts;
}

function showsLinkReader(layout: SidebarLayout | undefined): boolean {
  return layout?.columns[0]?.panels.some((panel) => panel.slot === "link-reader") === true;
}

export function restoreSidebarSessionLayout(
  saved: SidebarLayout,
  live?: SidebarLayout,
): SidebarLayout {
  return showsLinkReader(saved) && !showsLinkReader(live) ? closeSlot(saved, "link-reader") : saved;
}

export function updateSidebarSessionLayout(
  current: SidebarSessionLayouts | undefined,
  sessionKey: string,
  layout: SidebarLayout,
  options?: {
    geometryOnly?: boolean;
    dashboardPresentationOverride?: SidebarLayout["dashboardPresentationOverride"];
  },
): SidebarSessionLayouts {
  const key = sessionKey.trim();
  const layouts = { ...current };
  if (!key) {
    return layouts;
  }
  const previous = layouts[key];
  const normalized = normalizeSidebarLayout(layout);
  const next =
    options?.geometryOnly && previous
      ? {
          ...previous,
          dock: normalized.dock,
          columns: previous.columns.map((column) => {
            const geometry = normalized.columns.find((candidate) => candidate.id === column.id);
            return geometry
              ? {
                  ...column,
                  width: geometry.width,
                  height: geometry.height,
                  browserWidthPending: geometry.browserWidthPending,
                }
              : column;
          }),
        }
      : normalized;
  delete layouts[key];
  layouts[key] = {
    ...next,
    dashboardPresentationOverride:
      options?.dashboardPresentationOverride !== undefined
        ? options.dashboardPresentationOverride
        : previous
          ? previous.dashboardPresentationOverride
          : null,
  };
  return Object.fromEntries(Object.entries(layouts).slice(-MAX_SIDEBAR_SESSION_LAYOUTS));
}

export function normalizeSidebarSessionActivePanels(value: unknown): SidebarSessionActivePanels {
  const selections: SidebarSessionActivePanels = {};
  for (const [sessionKey, panelId] of Object.entries(asNonArrayRecord(value)).slice(
    -MAX_SIDEBAR_SESSION_LAYOUTS,
  )) {
    const key = sessionKey.trim();
    const id = typeof panelId === "string" ? panelId.trim() : "";
    if (key && id) {
      selections[key] = id;
    }
  }
  return selections;
}

export function updateSidebarSessionActivePanel(
  current: SidebarSessionActivePanels | undefined,
  sessionKey: string,
  panelId: string,
): SidebarSessionActivePanels {
  const key = sessionKey.trim();
  const id = panelId.trim();
  const selections = { ...current };
  if (!key || !id) {
    return selections;
  }
  delete selections[key];
  selections[key] = id;
  return Object.fromEntries(Object.entries(selections).slice(-MAX_SIDEBAR_SESSION_LAYOUTS));
}

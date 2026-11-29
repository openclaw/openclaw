import type { RouteLocation } from "@openclaw/uirouter";
import { INTERNAL_MEMORY_PATH_PARAM, pathForRoute } from "../../app-route-paths.ts";
import type { AgentSelectionCapability } from "../../app/agent-selection.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";

export const MODEL_SETTINGS_TARGET_IDS = { behavior: "settings-model-behavior" } as const;

export const APPEARANCE_SETTINGS_TARGET_IDS = {
  language: "settings-language",
  theme: "settings-appearance-theme",
  background: "settings-appearance-background",
  accent: "settings-appearance-accent",
  typography: "settings-appearance-typography",
  tabIcon: "settings-appearance-tab-icon",
  textSize: "settings-appearance-text-size",
  sidebar: "settings-appearance-sidebar",
  chat: "settings-appearance-chat",
  taskProgress: "settings-appearance-task-progress",
  devices: "settings-appearance-devices",
  sessionSources: "settings-session-sources",
} as const;

export const appearanceSettingsRouteTarget = (targetId: string) =>
  ({ routeId: "appearance", search: "?section=__appearance__", hash: `#${targetId}` }) as const;

export const SETTINGS_ROUTE_TARGETS = {
  modelBehavior: {
    routeId: "model-providers",
    hash: `#${MODEL_SETTINGS_TARGET_IDS.behavior}`,
  },
  appearanceLanguage: appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.language),
  appearanceSidebar: appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.sidebar),
  sessionSources: appearanceSettingsRouteTarget(APPEARANCE_SETTINGS_TARGET_IDS.sessionSources),
} as const;

export type ConfigRouteData = ReturnType<typeof configRouteData> & {
  /** Memory URL intent is applied only if a newer sidebar choice has not superseded it. */
  agentSelectionIntent?: { owner: AgentSelectionCapability; revision: number };
};

export type ConfigRouteSource = {
  read(): ConfigRouteData | null;
  subscribe(listener: () => void): () => void;
};

/** Section links show the heading; the progress action lands on its operable switch. */
export function revealConfigRouteTarget(target: HTMLElement) {
  const progressSwitch = target.id === APPEARANCE_SETTINGS_TARGET_IDS.taskProgress;
  if (progressSwitch) {
    target.focus({ preventScroll: true });
  }
  target.scrollIntoView?.({
    behavior: resolveScrollBehavior(),
    block: progressSwitch ? "center" : "start",
  });
}

export function configTargetIdFromHash(hash: string): string | null {
  if (!hash) {
    return null;
  }
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return null;
  }
}

export function canonicalGeneralSettingsLocation(location: RouteLocation, basePath: string) {
  const target =
    configTargetIdFromHash(location.hash) === "settings-general-model"
      ? SETTINGS_ROUTE_TARGETS.modelBehavior
      : SETTINGS_ROUTE_TARGETS.appearanceLanguage;
  return {
    pathname: pathForRoute(target.routeId, basePath),
    search: "search" in target ? target.search : "",
    hash: target.hash,
  };
}

export function configRouteData(location: RouteLocation) {
  const searchParams = new URLSearchParams(location.search);
  const pathname = searchParams.get(INTERNAL_MEMORY_PATH_PARAM) ?? location.pathname;
  searchParams.delete(INTERNAL_MEMORY_PATH_PARAM);
  const search = searchParams.toString();
  const section = searchParams.get("section")?.trim() || null;
  return {
    pathname,
    search: search ? `?${search}` : "",
    hash: location.hash,
    section,
    advanced: searchParams.get("advanced") === "1",
    /** Raw `?tab=`; curated hub pages normalize it against their own tab set. */
    tab: searchParams.get("tab")?.trim() || null,
    targetBlockId: configTargetIdFromHash(location.hash),
  };
}

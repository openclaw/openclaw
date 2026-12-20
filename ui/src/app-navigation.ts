import {
  pluginTabForLocation,
  type PluginTab,
  type RouteId,
  isSessionRouteId,
} from "./app-route-paths.ts";
import type {
  NativeDeviceSettingsCapability,
  NativeDeviceSettingsSnapshot,
} from "./app/native-device-settings.ts";
import type { IconName } from "./components/icon-data.ts";
import { t } from "./i18n/index.ts";

export type NavigationRouteId = RouteId;
export type ShellNavigationIntent = "sidebar-section";

type NavigationPresentation = readonly [icon: IconName, titleKey: string, subtitleKey?: string];

export {
  DEFAULT_SIDEBAR_ENTRIES,
  parseSidebarEntry,
  serializeSidebarEntry,
  sidebarEntriesByKey,
  SIDEBAR_NAV_ROUTES,
  type SidebarZoneEntry,
} from "./sidebar-entries.ts";

export function isPluginsHubRoute(routeId: NavigationRouteId): boolean {
  return (
    routeId === "plugins" ||
    routeId === "skills" ||
    routeId === "skill-workshop" ||
    routeId === "templates"
  );
}

export const SIDEBAR_NAVIGATION_VIEWS = [
  "dashboards",
  "automations",
  "portals",
  "customize",
  "sessions",
  "online",
  "plugin",
] as const;
export type SidebarNavigationView = (typeof SIDEBAR_NAVIGATION_VIEWS)[number];

export function sidebarSectionForRoute(
  route: NavigationRouteId,
): "automations" | "portals" | "customize" | "online" | undefined {
  if (route === "portals") {
    return "portals";
  }
  return route === "cron"
    ? "automations"
    : isPluginsHubRoute(route)
      ? "customize"
      : route === "activity" || route === "access"
        ? "online"
        : undefined;
}

export function sidebarViewForPage(
  route: NavigationRouteId,
  pluginSection = false,
): ReturnType<typeof sidebarSectionForRoute> | "sessions" | "plugin" {
  const section = sidebarSectionForRoute(route);
  if (section) {
    return section;
  }
  if (pluginSection) {
    return "plugin";
  }
  return isSessionRouteId(route) ||
    route === "new-session" ||
    route === "terminal" ||
    route === "systems" ||
    isSessionsHubRoute(route)
    ? "sessions"
    : undefined;
}

export function isSessionsHubRoute(routeId: NavigationRouteId): boolean {
  return routeId === "sessions" || routeId === "projects" || routeId === "worktrees";
}

export function isRailSectionPin(entry: string): boolean {
  return entry.startsWith("route:") || entry.startsWith("portal:");
}

export { personalSessionPinKeys } from "../../packages/gateway-protocol/src/schema/ui-navigation-preferences.ts";

type SettingsNavigationGroup = {
  labelKey: string | null;
  routes: readonly NavigationRouteId[];
};

export type SettingsSearchBlock = {
  routeId: RouteId;
  label: string;
  pathname?: string;
  search?: string;
  hash: string;
};

export const DEFAULT_SETTINGS_ROUTE = "profile";

const SETTINGS_NAVIGATION_GROUPS = [
  { labelKey: "nav.settingsGroupPreferences", routes: ["profile", "appearance", "notifications"] },
  { labelKey: "nav.settingsGroupDevice", routes: ["device", "device-permissions"] },
  {
    labelKey: "nav.settingsGroupConnections",
    routes: ["connection", "channels", "communications", "talk", "devices", "cloud-workers"],
  },
  {
    labelKey: "nav.settingsGroupAgents",
    routes: [
      "agents",
      "model-providers",
      "search",
      "plugin-settings",
      "skill-settings",
      "mcp",
      "memory",
      "automation",
    ],
  },
  { labelKey: "nav.settingsGroupTeam", routes: ["roles"] },
  {
    labelKey: "nav.settingsGroupSecurity",
    routes: ["security", "secrets", "approvals"],
  },
  {
    labelKey: "nav.settingsGroupSystem",
    routes: [
      "infrastructure",
      "labs",
      "advanced",
      "debug",
      "logs",
      "system-history",
      "updates",
      "about",
    ],
  },
] as const satisfies readonly SettingsNavigationGroup[];

const NON_ADMIN_SETTINGS_ROUTES: ReadonlySet<NavigationRouteId> = new Set([
  "profile",
  "appearance",
  "notifications",
  "connection",
  "channels",
  "talk",
  "devices",
  "agents",
  "model-providers",
  "search",
  "plugin-settings",
  "skill-settings",
  "memory",
  "approvals",
  "advanced",
  "debug",
  "logs",
  "about",
]);

export function isSettingsNavigationRouteVisible(
  routeId: NavigationRouteId,
  canAdmin: boolean,
  nativeDeviceSettings: NativeDeviceSettingsCapability | null = null,
): boolean {
  if (routeId === "device") {
    return nativeDeviceSettings !== null;
  }
  if (routeId === "device-permissions") {
    const snapshot = nativeDeviceSettings?.snapshot;
    return Boolean(
      snapshot &&
      (snapshot.permissions.entries.length > 0 ||
        snapshot.permissions.location ||
        snapshot.capabilities?.activeComputerPresenceEnabled !== undefined),
    );
  }
  if (routeId === "updates") {
    return canAdmin || nativeDeviceSettings !== null;
  }
  return canAdmin || NON_ADMIN_SETTINGS_ROUTES.has(routeId);
}

export function deviceSettingsGroupLabelKey(
  snapshot?: NativeDeviceSettingsSnapshot | null,
): string {
  const device = snapshot?.device;
  if (device?.platform === "macos") {
    return "nav.settingsGroupDevice";
  }
  if (device?.platform === "linux" || device?.platform === "windows") {
    return "nav.settingsGroupThisComputer";
  }
  if (device?.platform === "ios") {
    if (device.formFactor === "phone") {
      return "nav.settingsGroupThisIPhone";
    }
    if (device.formFactor === "pad") {
      return "nav.settingsGroupThisIPad";
    }
  }
  return "nav.settingsGroupThisDevice";
}

export function visibleSettingsNavigationGroups(
  canAdmin: boolean,
  nativeDeviceSettings: NativeDeviceSettingsCapability | null = null,
): readonly (SettingsNavigationGroup & { key: NavigationRouteId })[] {
  return SETTINGS_NAVIGATION_GROUPS.map((group) => ({
    key: group.routes[0],
    labelKey:
      group.labelKey === "nav.settingsGroupDevice"
        ? deviceSettingsGroupLabelKey(nativeDeviceSettings?.snapshot)
        : group.labelKey,
    routes: group.routes.filter((route) =>
      isSettingsNavigationRouteVisible(route, canAdmin, nativeDeviceSettings),
    ),
  })).filter((group) => group.routes.length > 0);
}

const SETTINGS_SUBPAGE_ROUTES: readonly NavigationRouteId[] = [
  "config",
  "ai-agents",
  "model-setup",
  "lobsterdex",
];
export const SETTINGS_SEARCHABLE_SUBPAGE_ROUTES: readonly NavigationRouteId[] = ["ai-agents"];

const SETTINGS_NAVIGATION_ROUTES: ReadonlySet<NavigationRouteId> = new Set([
  ...SETTINGS_NAVIGATION_GROUPS.flatMap((group) => group.routes),
  ...SETTINGS_SUBPAGE_ROUTES,
]);

function navigationPresentation(icon: IconName, key: string): NavigationPresentation {
  return [icon, `tabs.${key}`, `subtitles.${key}`];
}

const NAVIGATION_PRESENTATION: Record<NavigationRouteId, NavigationPresentation> = {
  settings: ["settings", "nav.settings", "common.settingsSections"],
  templates: navigationPresentation("blobster", "templates"),
  agents: navigationPresentation("bot", "agents"),
  activity: navigationPresentation("activity", "activity"),
  access: navigationPresentation("access", "access"),
  meetings: navigationPresentation("meetings", "meetings"),
  apps: navigationPresentation("layoutGrid", "apps"),
  portals: navigationPresentation("portals", "portals"),
  approvals: navigationPresentation("badgeCheck", "approvals"),
  roles: navigationPresentation("users", "roles"),
  workboard: navigationPresentation("workboard", "workboard"),
  worktrees: navigationPresentation("folder", "worktrees"),
  projects: navigationPresentation("folders", "projects"),
  channels: navigationPresentation("link", "channels"),
  connection: navigationPresentation("radio", "connection"),
  sessions: navigationPresentation("sessions", "sessions"),
  systems: navigationPresentation("systems", "systems"),
  usage: navigationPresentation("usage", "usage"),
  cron: navigationPresentation("automations", "cron"),
  skills: navigationPresentation("bookOpenText", "skills"),
  "skill-settings": navigationPresentation("bookOpenText", "skills"),
  plugins: ["customize", "tabs.customize", "subtitles.plugins"],
  "plugin-settings": navigationPresentation("plug", "plugins"),
  "skill-workshop": navigationPresentation("wrench", "skillWorkshop"),
  device: navigationPresentation("monitor", "device"),
  "device-permissions": navigationPresentation("shieldCheck", "devicePermissions"),
  devices: navigationPresentation("monitorSmartphone", "devices"),
  "cloud-workers": navigationPresentation("server", "cloudWorkers"),
  chat: navigationPresentation("messageSquare", "chat"),
  terminal: ["terminal", "terminal.title", "terminal.open"],
  dashboard: navigationPresentation("layoutDashboard", "chat"),
  dashboards: navigationPresentation("dashboards", "dashboards"),
  custodian: navigationPresentation("messageSquare", "chat"),
  "system-history": ["history", "systemHistory.title", "systemHistory.description"],
  config: ["settings", "nav.settings", "subtitles.config"],
  profile: navigationPresentation("circleUser", "profile"),
  communications: navigationPresentation("send", "communications"),
  appearance: navigationPresentation("palette", "appearance"),
  lobsterdex: navigationPresentation("bug", "lobsterdex"),
  automation: navigationPresentation("terminal", "automation"),
  mcp: navigationPresentation("wrench", "mcp"),
  memory: navigationPresentation("book", "memory"),
  search: navigationPresentation("search", "search"),
  talk: navigationPresentation("mic", "talk"),
  infrastructure: navigationPresentation("globe", "infrastructure"),
  labs: navigationPresentation("flaskConical", "labs"),
  updates: navigationPresentation("download", "updates"),
  about: navigationPresentation("fileText", "about"),
  "ai-agents": navigationPresentation("brain", "aiAgents"),
  "model-setup": navigationPresentation("spark", "modelSetup"),
  "model-providers": ["box", "routeTitles.modelProviders", "subtitles.modelProviders"],
  "memory-import": navigationPresentation("download", "memoryImport"),
  notifications: ["bell", "routeTitles.notifications", "subtitles.notifications"],
  security: navigationPresentation("shieldCheck", "security"),
  secrets: ["key", "tabs.secrets", "secretsStore.hint"],
  advanced: ["fileCode", "routeTitles.advanced", "subtitles.advanced"],
  debug: navigationPresentation("bug", "debug"),
  logs: navigationPresentation("scrollText", "logs"),
  plugin: navigationPresentation("plug", "plugin"),
  "new-session": ["plus", "newSession.title"],
};

export function isSettingsNavigationRoute(routeId: NavigationRouteId): boolean {
  return SETTINGS_NAVIGATION_ROUTES.has(routeId);
}

export function isSettingsTakeover(
  routeId: RouteId | undefined,
  tabs?: readonly PluginTab[],
  location?: { pathname: string; search: string },
  basePath = "",
): boolean {
  return (
    (routeId !== undefined && isSettingsNavigationRoute(routeId)) ||
    (routeId === "plugin" &&
      pluginTabForLocation(tabs, location, basePath)?.placement === "settings")
  );
}

export function navigationIconForRoute(routeId: NavigationRouteId): IconName {
  return NAVIGATION_PRESENTATION[routeId]?.[0] ?? "folder";
}

export function titleForRoute(routeId: NavigationRouteId, translate = t): string {
  const [, titleKey] = NAVIGATION_PRESENTATION[routeId];
  return translate(titleKey);
}

export function pageTitleForRoute(
  routeId: NavigationRouteId,
  deviceSnapshot?: NativeDeviceSettingsSnapshot | null,
  pluginPageLabel?: () => string | undefined,
): string {
  if (routeId === "device") {
    return t(deviceSettingsGroupLabelKey(deviceSnapshot));
  }
  return (routeId === "plugin" && pluginPageLabel?.()) || titleForRoute(routeId);
}

export function formatDocumentTitle(options: {
  context: string;
  attentionCount?: number;
  brandName?: string;
}): string {
  const brandName = options.brandName ?? "OpenClaw";
  const base = options.context.endsWith(brandName)
    ? options.context
    : `${options.context} — ${brandName}`;
  if (options.attentionCount && options.attentionCount > 0) {
    return `(${options.attentionCount}) ${base}`;
  }
  return base;
}

export function subtitleForRoute(routeId: NavigationRouteId, translate = t): string {
  const subtitleKey = NAVIGATION_PRESENTATION[routeId][2];
  return subtitleKey ? translate(subtitleKey) : "";
}

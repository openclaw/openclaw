import { isValidWorkboardBoardId } from "@openclaw/workboard-contract";
import {
  DEFAULT_RAIL_SHORTCUTS,
  parseSidebarSessionReference,
} from "../../packages/gateway-protocol/src/schema/ui-navigation-preferences.ts";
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

export const SIDEBAR_NAV_ROUTES = [
  "dashboards",
  "usage",
  "cron",
  "sessions",
  "systems",
  "meetings",
  "plugins",
  "portals",
] as const satisfies readonly NavigationRouteId[];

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

type PersistedSidebarRoute = (typeof SIDEBAR_NAV_ROUTES)[number];

function isPersistedSidebarRoute(value: unknown): value is PersistedSidebarRoute {
  return SIDEBAR_NAV_ROUTES.includes(value as PersistedSidebarRoute);
}

export type SidebarZoneEntry =
  | { type: "route"; route: PersistedSidebarRoute }
  | { type: "plugin"; key: string }
  | { type: "session"; key: string; rail?: true }
  | { type: "person"; profileId: string }
  | { type: "portal"; key: string };

export const DEFAULT_SIDEBAR_ENTRIES = DEFAULT_RAIL_SHORTCUTS;

export function parseSidebarEntry(value: unknown): SidebarZoneEntry | null {
  if (typeof value !== "string") {
    return null;
  }
  if (value.startsWith("route:")) {
    const route = value.slice("route:".length);
    if (route === "workboard") {
      return { type: "plugin", key: "workboard/workboard" };
    }
    return isPersistedSidebarRoute(route) ? { type: "route", route } : null;
  }
  if (value.startsWith("person:")) {
    const profileId = value.slice("person:".length).trim();
    if (!profileId || /\s/u.test(profileId)) {
      return null;
    }
    for (let index = 0; index < profileId.length; index += 1) {
      if (profileId.charCodeAt(index) < 32) {
        return null;
      }
    }
    return { type: "person", profileId };
  }
  if (value.startsWith("portal:")) {
    const key = value.slice("portal:".length);
    return /^[\w.-]{1,128}$/u.test(key) ? { type: "portal", key } : null;
  }
  if (value.startsWith("workboard:")) {
    const boardId = value.slice("workboard:".length).trim();
    return isValidWorkboardBoardId(boardId)
      ? { type: "plugin", key: `workboard/board-${boardId}` }
      : null;
  }
  if (value.startsWith("plugin:")) {
    const key = value.slice("plugin:".length);
    const separator = key.indexOf("/");
    return separator > 0 && separator < key.length - 1 ? { type: "plugin", key } : null;
  }
  const key = parseSidebarSessionReference(value);
  if (!key) {
    return null;
  }
  return value.startsWith("session-rail:")
    ? { type: "session", key, rail: true }
    : { type: "session", key };
}

export function serializeSidebarEntry(entry: SidebarZoneEntry): string {
  const prefix = entry.type === "session" && entry.rail ? "session-rail" : entry.type;
  const key =
    entry.type === "route" ? entry.route : entry.type === "person" ? entry.profileId : entry.key;
  return `${prefix}:${key}`;
}

export function isRailSectionPin(entry: string): boolean {
  return entry.startsWith("route:") || entry.startsWith("portal:");
}

export { personalSessionPinKeys } from "../../packages/gateway-protocol/src/schema/ui-navigation-preferences.ts";

export function normalizeSidebarEntries(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return [...sidebarEntriesByKey(value).keys()];
}

export function sidebarEntriesByKey(values: readonly unknown[]): Map<string, SidebarZoneEntry> {
  const entries = new Map<string, SidebarZoneEntry>();
  for (const value of values) {
    const entry = parseSidebarEntry(value);
    if (entry) {
      entries.set(serializeSidebarEntry(entry), entry);
    }
  }
  return entries;
}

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
  { labelKey: null, routes: ["custodian"] },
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
    routes: ["infrastructure", "labs", "advanced", "debug", "logs", "updates", "about"],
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
  custodian: navigationPresentation("lobster", "custodian"),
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

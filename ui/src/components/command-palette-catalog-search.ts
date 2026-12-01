import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionsSearchHit } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type {
  AgentsListResult,
  GatewaySessionRow,
  ModelCatalogResult,
  SkillStatusReport,
} from "../api/types.ts";
import {
  SETTINGS_SEARCHABLE_SUBPAGE_ROUTES,
  subtitleForRoute,
  visibleSettingsNavigationGroups,
} from "../app-navigation.ts";
import type { RouteId } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { NativeDeviceSettingsCapability } from "../app/native-device-settings.ts";
import { hasOperatorReadAccess } from "../app/operator-access.ts";
import { t } from "../i18n/index.ts";
import { registerAppsEnglish } from "../i18n/locales/en-apps.ts";
import { registerCommandPaletteEnglish } from "../i18n/locales/en-command-palette.ts";
import { registerRouteSubtitlesEnglish } from "../i18n/locales/en-route-subtitles.ts";
import { readCronInventory } from "../lib/cron/inventory.ts";
import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import type { PluginListResult } from "../lib/plugins/index.ts";
import { handOffSelectedPlugin } from "../lib/plugins/selected-plugin.ts";
import { settingsNavigationLabelForRoute } from "../lib/settings-navigation.ts";
import { SETTINGS_SEARCH_TARGETS } from "../pages/config/settings-targets.ts";
import type { IconName } from "./icon-data.ts";
import { askBrandLabel } from "./theme-brand-label.ts";

registerRouteSubtitlesEnglish();

registerCommandPaletteEnglish();

registerAppsEnglish();

export type CommandPaletteItem = {
  id: string;
  label: string;
  icon: IconName;
  category:
    | "agents"
    | "apps"
    | "automations"
    | "models"
    | "plugins"
    | "settings"
    | "skills"
    | "search"
    | "navigation"
    | "chats"
    | "archived"
    | "more"
    | "messages";
  action: string;
  session?: GatewaySessionRow;
  messageHit?: SessionsSearchHit;
  search?: string;
  hash?: string;
  agentId?: string;
  skillKey?: string;
  pluginId?: string;
  prepareNavigation?: () => void;
  catalogId?: string;
  hasPluginIcon?: boolean;
  description?: string;
  searchText?: string;
  /** Searchable only while the current model catalog permits unrestricted selection. */
  primaryModel?: string;
};

const CATEGORY_LABEL_KEYS = new Map([
  ["search", "palette.categories.search"],
  ["navigation", "palette.categories.navigation"],
  ["skills", "palette.categories.skills"],
  ["agents", "palette.items.agents"],
  ["apps", "palette.items.apps"],
  ["automations", "palette.items.scheduled"],
  ["models", "routeTitles.modelProviders"],
  ["plugins", "palette.items.plugins"],
  ["settings", "palette.items.settings"],
  ["chats", "sessionsView.title"],
  ["archived", "palette.archived"],
  ["more", "palette.categories.more"],
  ["messages", "palette.categories.messages"],
]);

export function commandPaletteCategoryLabel(category: string): string {
  const key = CATEGORY_LABEL_KEYS.get(category);
  return key ? t(key) : category;
}

const CATALOG_SEARCH_LIMIT = 10;

function navigationItem(
  routeId: RouteId,
  label: string,
  icon: IconName,
  options: { id?: string; description?: string } = {},
): CommandPaletteItem {
  return {
    ...options,
    id: `nav-${options.id ?? routeId}`,
    label,
    icon,
    category: "navigation",
    action: `nav:${routeId}`,
  };
}

function getCommandPaletteBaseItems(
  desktopAvailable: boolean,
  custodianAvailable: boolean,
): CommandPaletteItem[] {
  return [
    navigationItem("new-session", t("newSession.title"), "plus"),
    navigationItem("sessions", t("palette.items.sessions"), "fileText"),
    navigationItem("meetings", t("tabs.meetings"), "book", {
      description: t("subtitles.meetings"),
    }),
    navigationItem("cron", t("palette.items.scheduled"), "scrollText"),
    navigationItem("skills", t("palette.items.skills"), "zap"),
    navigationItem("plugins", t("palette.items.plugins"), "plug"),
    navigationItem("apps", t("palette.items.apps"), "layoutGrid"),
    navigationItem("appearance", t("palette.items.settings"), "settings", { id: "settings" }),
    navigationItem("agents", t("palette.items.agents"), "folder"),
    {
      id: "slash:verbose",
      label: "/verbose",
      icon: "terminal",
      category: "search",
      action: "/verbose full",
      description: t("palette.descriptions.verboseMode"),
    },
    ...(
      [
        [desktopAvailable, "desktop", "palette.items.desktop", "monitor"],
        [custodianAvailable, "custodian", "nav.askOpenClaw", "lobster"],
      ] as const
    ).flatMap(([available, panel, labelKey, icon]) =>
      available
        ? [
            {
              id: `panel-${panel}`,
              label: panel === "custodian" ? askBrandLabel() : t(labelKey),
              icon,
              category: "navigation" as const,
              action: `panel:${panel}`,
            },
          ]
        : [],
    ),
  ];
}

export function filterCommandPaletteItems(params: {
  query: string;
  includeSlashCommands: boolean;
  sessionItems: readonly CommandPaletteItem[];
  catalogItems: readonly CommandPaletteItem[];
  desktopAvailable: boolean;
  custodianAvailable: boolean;
  primaryModelSearch?: boolean;
}): CommandPaletteItem[] {
  const baseItems = getCommandPaletteBaseItems(
    params.desktopAvailable,
    params.custodianAvailable,
  ).filter((item) => params.includeSlashCommands || item.category !== "search");
  if (!params.query) {
    return baseItems;
  }
  const query = normalizeLowercaseStringOrEmpty(params.query).normalize("NFC");
  const metadataRank = 1;
  const matchRank = (item: CommandPaletteItem) => {
    const label = normalizeLowercaseStringOrEmpty(item.label).normalize("NFC");
    const position = label.indexOf(query);
    if (position >= 0) {
      return label === query ? 4 : position === 0 ? 3 : 2;
    }
    return normalizeLowercaseStringOrEmpty(item.description).normalize("NFC").includes(query) ||
      normalizeLowercaseStringOrEmpty(item.searchText).normalize("NFC").includes(query) ||
      (params.primaryModelSearch &&
        normalizeLowercaseStringOrEmpty(item.primaryModel).normalize("NFC").includes(query))
      ? metadataRank
      : 0;
  };
  const ranked = (items: readonly CommandPaletteItem[]) =>
    items
      .map((item) => ({ item, rank: matchRank(item) }))
      .filter(({ rank }) => rank > 0)
      .toSorted(
        (left, right) => right.rank - left.rank || left.item.label.localeCompare(right.item.label),
      );
  const commandMatches = [
    ...ranked(baseItems),
    ...ranked(params.catalogItems).slice(0, CATALOG_SEARCH_LIMIT),
  ].toSorted((left, right) => right.rank - left.rank);
  const sessions = (category: CommandPaletteItem["category"]) =>
    params.sessionItems.filter((item) => item.category === category);
  // Commands you named, your sessions, archived sessions, loose command matches by
  // description or keyword, then message text.
  return [
    ...commandMatches.filter(({ rank }) => rank > metadataRank).map(({ item }) => item),
    ...sessions("chats"),
    ...sessions("archived"),
    // A separate group keeps loose matches from joining a named match's group up top.
    ...commandMatches
      .filter(({ rank }) => rank === metadataRank)
      .map(({ item }): CommandPaletteItem =>
        Object.assign({}, item, { category: "more" as const }),
      ),
    ...sessions("messages"),
  ];
}

const APP_CARDS = [
  "ios",
  "android",
  "appleWatch",
  "wearOs",
  "macos",
  "windows",
  "linux",
  "chrome",
  "plugins",
] as const;

export function getStaticCommandPaletteCatalogItems(
  canAdmin: boolean,
  nativeDeviceSettings: NativeDeviceSettingsCapability | null = null,
): CommandPaletteItem[] {
  const settings = visibleSettingsNavigationGroups(canAdmin, nativeDeviceSettings)
    .flatMap((group) => group.routes)
    .concat(SETTINGS_SEARCHABLE_SUBPAGE_ROUTES)
    .map((routeId) => ({
      id: `settings-${routeId}`,
      label: settingsNavigationLabelForRoute(routeId),
      icon: "settings" as const,
      category: "settings" as const,
      action: `nav:${routeId}`,
      description: subtitleForRoute(routeId),
      searchText: routeId,
    }));
  const apps = APP_CARDS.map((card) => ({
    id: `app-${card}`,
    label: t(`appsPage.cards.${card}.title`),
    icon: "layoutGrid" as const,
    category: "apps" as const,
    action: "nav:apps",
    description: t(`appsPage.cards.${card}.desc`),
    searchText: card,
  }));
  const capture = SETTINGS_SEARCH_TARGETS.meetingCapture;
  return [
    ...settings,
    ...(canAdmin
      ? [
          {
            id: "settings-meeting-capture",
            label: t(capture.labelKey),
            icon: "settings" as const,
            category: "settings" as const,
            action: `nav:${capture.routeId}`,
            search: capture.search,
            hash: capture.hash,
            searchText: capture.aliases,
          },
        ]
      : []),
    ...apps,
  ];
}

export function commandPaletteCatalogSource(
  context: ApplicationContext,
  iconUrl: (id: string) => string | undefined,
) {
  const { gateway, agentSelection } = context;
  const { hello, client, pluginCapabilities } = gateway.snapshot;
  const generation = pluginCapabilities?.generation;
  const scope = gatewayPresentationScope(gateway);
  const agent = agentSelection.state.selectedId;
  const agentRevision = agentSelection.intentRevision;
  return {
    agents: () => context.agents?.ensureList?.() ?? Promise.resolve(null),
    methodAvailable: (method: string) =>
      hasOperatorReadAccess(hello?.auth ?? null) &&
      Boolean(isGatewayMethodAdvertised({ hello }, method)),
    onSelectInstalledPlugin: (plugin: PluginListResult["plugins"][number]) =>
      handOffSelectedPlugin(gateway, {
        plugin: {
          id: plugin.id,
          name: plugin.name,
          description: plugin.description,
          packageName: plugin.packageName,
          version: plugin.version,
          hasIcon: plugin.hasIcon,
          enabled: plugin.enabled,
          removable: plugin.removable,
        },
        iconUrl: iconUrl(plugin.id),
        agentRevision,
        current: () =>
          gatewayPresentationScope(gateway) === scope &&
          gateway.snapshot.phase === "connected" &&
          gateway.snapshot.hello === hello &&
          gateway.snapshot.client === client &&
          gateway.snapshot.pluginCapabilities?.generation === generation &&
          agentSelection.state.selectedId === agent &&
          agentSelection.intentRevision === agentRevision,
      }),
  };
}

export async function loadCommandPaletteCatalogItems(params: {
  client: GatewayBrowserClient;
  agentId: string;
  agents: () => Promise<AgentsListResult | null>;
  onSelectInstalledPlugin?: (plugin: PluginListResult["plugins"][number]) => void;
  methodAvailable: (method: string) => boolean;
}): Promise<CommandPaletteItem[]> {
  const requestIfAvailable = async <T>(
    method: string,
    requestParams: unknown,
  ): Promise<T | null> =>
    params.methodAvailable(method)
      ? params.client.request<T>(method, requestParams).catch(() => null)
      : null;
  const [agents, automations, skills, plugins] = await Promise.all([
    params.agents().catch(() => null),
    params.methodAvailable("cron.list")
      ? readCronInventory(params.client, {
          includeDisabled: true,
          compact: true,
          limit: 200,
          offset: 0,
          sortBy: "name",
          sortDir: "asc",
        }).catch(() => null)
      : null,
    requestIfAvailable<SkillStatusReport>("skills.status", { agentId: params.agentId }),
    requestIfAvailable<PluginListResult>("plugins.list", {}),
  ]);

  return [
    ...(agents?.agents ?? []).map((agent) => ({
      id: `agent-${agent.id}`,
      label: agent.identity?.name ?? agent.name ?? agent.id,
      icon: "bot" as const,
      category: "agents" as const,
      action: "nav:agents",
      agentId: agent.id,
      description: agent.id,
      searchText: [agent.id, agent.workspace, agent.identity?.theme].filter(Boolean).join(" "),
      primaryModel: agent.model?.primary,
    })),
    ...(automations?.jobs ?? []).map((job) => ({
      id: `automation-${job.id}`,
      label: job.displayName ?? job.name,
      icon: "calendarClock" as const,
      category: "automations" as const,
      action: "nav:cron",
      search: `?job=${encodeURIComponent(job.id)}`,
      searchText: [job.id, job.declarationKey, job.name, job.agentId].filter(Boolean).join(" "),
    })),
    ...(skills?.skills ?? []).map((skill) => ({
      id: `skill-${skill.skillKey}`,
      label: skill.name,
      icon: "zap" as const,
      category: "skills" as const,
      action: "nav:skills",
      skillKey: skill.skillKey,
      search: `?agent=${encodeURIComponent(params.agentId)}`,
      description: skill.description,
      searchText: [skill.skillKey, skill.source].filter(Boolean).join(" "),
    })),
    ...(plugins?.plugins ?? []).map((plugin) => ({
      id: `plugin-${plugin.id}`,
      label: plugin.name,
      icon: "plug" as const,
      category: "plugins" as const,
      action: plugin.installed ? "nav:plugin-settings" : "nav:plugins",
      pluginId: plugin.id,
      prepareNavigation: plugin.installed
        ? () => params.onSelectInstalledPlugin?.(plugin)
        : undefined,
      catalogId: plugin.installed ? undefined : plugin.catalogId,
      hasPluginIcon: plugin.hasIcon,
      description: plugin.description,
      searchText: [plugin.id, plugin.packageName, plugin.category, plugin.kind?.join(" ")]
        .filter(Boolean)
        .join(" "),
    })),
  ];
}

export function getCommandPaletteModelItems(
  catalog: Pick<ModelCatalogResult, "models">,
): CommandPaletteItem[] {
  return catalog.models.map((model) => ({
    // Both IDs can contain separators; selection needs a lossless pair.
    id: `model-${JSON.stringify([model.provider, model.id])}`,
    label: model.name || model.id,
    icon: "brain" as const,
    category: "models" as const,
    action: "nav:model-providers",
    description: model.provider,
    searchText: [model.id, model.provider, model.alias, model.tags?.join(" ")]
      .filter(Boolean)
      .join(" "),
  }));
}

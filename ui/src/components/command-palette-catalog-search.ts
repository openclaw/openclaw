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
  DEFAULT_SETTINGS_ROUTE,
  SETTINGS_SEARCHABLE_SUBPAGE_ROUTES,
  subtitleForRoute,
  visibleSettingsNavigationGroups,
} from "../app-navigation.ts";
import type { RouteId } from "../app-route-paths.ts";
import type { NativeDeviceSettingsCapability } from "../app/native-device-settings.ts";
import { t } from "../i18n/index.ts";
import { registerAppsEnglish } from "../i18n/locales/en-apps.ts";
import { registerCommandPaletteEnglish } from "../i18n/locales/en-command-palette.ts";
import { registerRouteSubtitlesEnglish } from "../i18n/locales/en-route-subtitles.ts";
import { readCronInventory } from "../lib/cron/inventory.ts";
import { isGatewayAccessDeniedError } from "../lib/gateway-errors.ts";
import type { PluginListResult } from "../lib/plugins/index.ts";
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
  catalogId?: string;
  hasPluginIcon?: boolean;
  description?: string;
  searchText?: string;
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
    navigationItem(DEFAULT_SETTINGS_ROUTE, t("palette.items.settings"), "settings", {
      id: "settings",
    }),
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

type NormalizedSearchFields = {
  rawLabel: string;
  rawDescription: string | undefined;
  rawSearchText: string | undefined;
  rawPrimaryModel: string | undefined;
  label: string;
  description: string;
  searchText: string;
  primaryModel: string;
};

const normalizedItemFields = new WeakMap<CommandPaletteItem, NormalizedSearchFields>();
const labelCollator = new Intl.Collator();

function normalizeSearchField(value: string | undefined): string {
  const lowered = normalizeLowercaseStringOrEmpty(value);
  return lowered ? lowered.normalize("NFC") : "";
}

function readNormalizedSearchFields(item: CommandPaletteItem): NormalizedSearchFields {
  const cached = normalizedItemFields.get(item);
  if (
    cached &&
    cached.rawLabel === item.label &&
    cached.rawDescription === item.description &&
    cached.rawSearchText === item.searchText &&
    cached.rawPrimaryModel === item.primaryModel
  ) {
    return cached;
  }
  const fields: NormalizedSearchFields = {
    rawLabel: item.label,
    rawDescription: item.description,
    rawSearchText: item.searchText,
    rawPrimaryModel: item.primaryModel,
    label: normalizeSearchField(item.label),
    description: normalizeSearchField(item.description),
    searchText: normalizeSearchField(item.searchText),
    primaryModel: normalizeSearchField(item.primaryModel),
  };
  normalizedItemFields.set(item, fields);
  return fields;
}

function compareCommandPaletteLabels(left: string, right: string): number {
  return labelCollator.compare(left, right);
}

export function filterCommandPaletteItems(params: {
  query: string;
  includeSlashCommands: boolean;
  catalogItems: readonly CommandPaletteItem[];
  desktopAvailable: boolean;
  custodianAvailable: boolean;
  primaryModelSearch?: boolean;
}) {
  const baseItems = getCommandPaletteBaseItems(
    params.desktopAvailable,
    params.custodianAvailable,
  ).filter((item) => params.includeSlashCommands || item.category !== "search");
  if (!params.query) {
    return { named: baseItems, more: [] };
  }
  const query = normalizeSearchField(params.query);
  const metadataRank = 1;
  const matchRank = (item: CommandPaletteItem, minRank: number) => {
    const fields = readNormalizedSearchFields(item);
    const position = fields.label.indexOf(query);
    if (position >= 0) {
      return fields.label === query ? 4 : position === 0 ? 3 : 2;
    }
    if (minRank > metadataRank) {
      return 0;
    }
    return fields.description.includes(query) ||
      fields.searchText.includes(query) ||
      (params.primaryModelSearch && fields.primaryModel.includes(query))
      ? metadataRank
      : 0;
  };
  const rankedBase: Array<{ item: CommandPaletteItem; rank: number }> = [];
  for (const item of baseItems) {
    const rank = matchRank(item, 1);
    if (rank > 0) {
      rankedBase.push({ item, rank });
    }
  }
  rankedBase.sort(
    (left, right) =>
      right.rank - left.rank || compareCommandPaletteLabels(left.item.label, right.item.label),
  );
  const topCatalog: Array<{ item: CommandPaletteItem; rank: number }> = [];
  for (const item of params.catalogItems) {
    const cutoff =
      topCatalog.length === CATALOG_SEARCH_LIMIT ? topCatalog[CATALOG_SEARCH_LIMIT - 1] : undefined;
    const rank = matchRank(item, cutoff ? cutoff.rank : 1);
    if (rank === 0) {
      continue;
    }
    if (
      cutoff &&
      (rank < cutoff.rank ||
        (rank === cutoff.rank && compareCommandPaletteLabels(item.label, cutoff.item.label) >= 0))
    ) {
      continue;
    }
    let insertAt = topCatalog.length;
    while (insertAt > 0) {
      const previous = topCatalog[insertAt - 1]!;
      if (
        rank > previous.rank ||
        (rank === previous.rank && compareCommandPaletteLabels(item.label, previous.item.label) < 0)
      ) {
        insertAt -= 1;
      } else {
        break;
      }
    }
    topCatalog.splice(insertAt, 0, { item, rank });
    if (topCatalog.length > CATALOG_SEARCH_LIMIT) {
      topCatalog.pop();
    }
  }
  const commandMatches = [...rankedBase, ...topCatalog].toSorted(
    (left, right) => right.rank - left.rank,
  );
  const named: CommandPaletteItem[] = [];
  const more: CommandPaletteItem[] = [];
  for (const { item, rank } of commandMatches) {
    if (rank > metadataRank) {
      named.push(item);
    } else if (rank === metadataRank) {
      more.push(Object.assign({}, item, { category: "more" as const }));
    }
  }
  return { named, more };
}

export function mergeCommandPaletteItems(
  commands: ReturnType<typeof filterCommandPaletteItems>,
  sessionItems: readonly CommandPaletteItem[],
) {
  const sessions = (category: CommandPaletteItem["category"]) =>
    sessionItems.filter((item) => item.category === category);
  const installable = (item: CommandPaletteItem) =>
    item.category === "plugins" && item.action === "nav:plugins";
  return [
    ...commands.named.filter((item) => !installable(item)),
    ...sessions("chats"),
    ...sessions("archived"),
    ...commands.named
      .filter(installable)
      .map((item): CommandPaletteItem => ({ ...item, category: "more" })),
    ...commands.more,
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

export const COMMAND_PALETTE_CATALOG_SOURCES = [
  "agents",
  "automations",
  "skills",
  "plugins",
] as const;
export type CommandPaletteCatalogSource = (typeof COMMAND_PALETTE_CATALOG_SOURCES)[number];

export function commandPaletteCatalogReads(params: {
  client: GatewayBrowserClient;
  agentId: string;
  agents: () => Promise<AgentsListResult | null>;
  methodAvailable: (method: string) => boolean;
}): Record<CommandPaletteCatalogSource, () => Promise<CommandPaletteItem[]>> {
  const requestIfAvailable = async <T>(
    method: string,
    requestParams: unknown,
  ): Promise<T | null> =>
    params.methodAvailable(method) ? params.client.request<T>(method, requestParams) : null;
  return {
    agents: async () =>
      (await params.agents().catch(() => null))?.agents.map((agent) => ({
        id: `agent-${agent.id}`,
        label: agent.identity?.name ?? agent.name ?? agent.id,
        icon: "bot" as const,
        category: "agents" as const,
        action: "nav:agents",
        agentId: agent.id,
        description: agent.id,
        searchText: [agent.id, agent.workspace, agent.identity?.theme].filter(Boolean).join(" "),
        primaryModel: agent.model?.primary,
      })) ?? [],
    automations: async () => {
      if (!params.methodAvailable("cron.list")) {
        return [];
      }
      const automations = await readCronInventory(params.client, {
        includeDisabled: true,
        compact: true,
        limit: 200,
        offset: 0,
        sortBy: "name",
        sortDir: "asc",
      }).catch((error: unknown) => {
        if (isGatewayAccessDeniedError(error)) {
          return null;
        }
        throw error;
      });
      return (automations?.jobs ?? []).map((job) => ({
        id: `automation-${job.id}`,
        label: job.displayName ?? job.name,
        icon: "automations" as const,
        category: "automations" as const,
        action: "nav:cron",
        search: `?job=${encodeURIComponent(job.id)}`,
        searchText: [job.id, job.declarationKey, job.name, job.agentId].filter(Boolean).join(" "),
      }));
    },
    skills: async () => {
      const skills = await requestIfAvailable<SkillStatusReport>("skills.status", {
        agentId: params.agentId,
      });
      return (skills?.skills ?? []).map((skill) => ({
        id: `skill-${skill.skillKey}`,
        label: skill.name,
        icon: "zap" as const,
        category: "skills" as const,
        action: "nav:skills",
        skillKey: skill.skillKey,
        search: `?agent=${encodeURIComponent(params.agentId)}`,
        description: skill.description,
        searchText: [skill.skillKey, skill.source].filter(Boolean).join(" "),
      }));
    },
    plugins: async () => {
      const plugins = await requestIfAvailable<PluginListResult>("plugins.list", {});
      return (plugins?.plugins ?? []).map((plugin) => ({
        id: `plugin-${plugin.id}`,
        label: plugin.name,
        icon: "plug" as const,
        category: "plugins" as const,
        action: plugin.installed ? "nav:plugin-settings" : "nav:plugins",
        pluginId: plugin.id,
        catalogId: plugin.installed ? undefined : plugin.catalogId,
        hasPluginIcon: plugin.hasIcon,
        description: plugin.description,
        searchText: [plugin.id, plugin.packageName, plugin.category, plugin.kind?.join(" ")]
          .filter(Boolean)
          .join(" "),
      }));
    },
  };
}

export function getCommandPaletteModelItems(
  catalog: Pick<ModelCatalogResult, "models">,
): CommandPaletteItem[] {
  return catalog.models.map((model) => ({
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

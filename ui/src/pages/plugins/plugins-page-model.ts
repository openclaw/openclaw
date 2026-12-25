import { t } from "../../i18n/index.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import type {
  PluginCatalogItem,
  PluginDiscoveryDetailResult,
  PluginDiscoveryEntry,
  PluginListResult,
  PluginInstallRequest,
  PluginsInspectResult,
} from "../../lib/plugins/index.ts";
import type { InstalledPluginDetailTab } from "./detail-tabs.ts";
import type { PluginRowMessage } from "./plugin-row-message.tsx";
import type { PluginToolPreview } from "./tool-preview.tsx";

registerPluginManagementEnglish();

export type PluginMutationAction = "install" | "enable" | "disable" | "uninstall";

export type InspectedClawHubRelease = { owner: PluginCatalogItem; plugin: PluginCatalogItem };

export function matchingClawHubRelease(
  plugin: Pick<PluginCatalogItem, "version" | "clawhubRelease">,
  packageName: string | undefined,
) {
  const release = plugin.clawhubRelease;
  return release && release.packageName === packageName && release.version === plugin.version
    ? release
    : undefined;
}

export function installedClawHubFamily(
  owner: PluginCatalogItem,
  catalog?: PluginDiscoveryDetailResult | null,
  inspection?: PluginsInspectResult | null,
) {
  const fromClawHub = inspection
    ? inspection.plugin.id === owner.id && inspection.source?.kind === "clawhub"
    : Boolean(owner.clawhubPackage);
  return (
    owner.clawhubFamily ??
    (matchingClawHubRelease(owner, owner.clawhubPackage)
      ? "bundle-plugin"
      : fromClawHub
        ? catalog?.plugin.catalog.family
        : undefined)
  );
}

export function canRecoverInstalledClawHubRelease(
  owner: PluginCatalogItem,
  inspection: PluginsInspectResult,
): boolean {
  const { plugin, source } = inspection;
  return (
    owner.installed &&
    owner.clawhubFamily !== "code-plugin" &&
    plugin.installed &&
    plugin.id === owner.id &&
    source?.kind === "clawhub" &&
    Boolean(source.packageName) &&
    (owner.clawhubPackage
      ? source.packageName === owner.clawhubPackage
      : Boolean(owner.catalogId?.startsWith("local_") && source.integrity)) &&
    (Boolean(source.integrity) || (Boolean(owner.version) && plugin.version === owner.version))
  );
}

export function inspectedClawHubRelease(
  owner: PluginCatalogItem,
  inspection: PluginsInspectResult,
): InspectedClawHubRelease | undefined {
  const { plugin } = inspection;
  const release = matchingClawHubRelease(plugin, inspection.source?.packageName);
  if (
    !plugin.version ||
    !canRecoverInstalledClawHubRelease(owner, inspection) ||
    (!release &&
      (plugin.version !== owner.version ||
        matchingClawHubRelease(owner, inspection.source?.packageName)))
  ) {
    return undefined;
  }
  return {
    owner,
    plugin: {
      ...owner,
      version: plugin.version,
      name: plugin.name,
      description: plugin.description ?? owner.description,
      clawhubRelease: release,
      recommendedPrompts:
        release?.recommendedPrompts ??
        inspection.overview?.recommendedPrompts ??
        owner.recommendedPrompts,
    },
  };
}

export function presentedInstalledPlugin(
  owner: PluginCatalogItem,
  release?: InspectedClawHubRelease,
) {
  return release?.owner === owner ? release.plugin : owner;
}

export type PluginsPageDetail = {
  release?: InspectedClawHubRelease;
  catalog?: PluginDiscoveryDetailResult;
  catalogLoading?: boolean;
  tools?: PluginToolPreview[];
  pluginId: string;
  inspection: PluginsInspectResult | null;
};

export type PluginsPageCatalogDetail = {
  id: string;
  preview?: PluginCatalogIdentity;
  result: PluginDiscoveryDetailResult | null;
  error?: string;
};

export type PluginCatalogIdentity = {
  id: string;
  catalog: Pick<
    PluginDiscoveryEntry["catalog"],
    "name" | "summary" | "author" | "official" | "imageUrl"
  >;
};

export function createPluginsPageState(): {
  result: PluginListResult | null;
  error: string | null;
  busy: Record<string, PluginMutationAction>;
  messages: Record<string, PluginRowMessage>;
  detail: PluginsPageDetail | null;
  iconUrls: Record<string, string>;
  catalogIconUrls: Record<string, string>;
  pageNotice: PluginRowMessage | null;
  catalogDetail: PluginsPageCatalogDetail | null;
  installedDetailTab: InstalledPluginDetailTab;
} {
  return {
    result: null,
    error: null,
    busy: {},
    messages: {},
    detail: null,
    iconUrls: {},
    catalogIconUrls: {},
    pageNotice: null,
    catalogDetail: null,
    installedDetailTab: "readme",
  };
}

export function mergePluginCatalogItem(
  current: PluginListResult | null,
  plugin: PluginCatalogItem,
): PluginListResult | null {
  if (!current) {
    return current;
  }
  const existingIndex = current.plugins.findIndex((entry) => entry.id === plugin.id);
  const plugins = [...current.plugins];
  if (existingIndex >= 0) {
    plugins[existingIndex] = plugin;
  } else {
    plugins.push(plugin);
  }
  return { ...current, plugins };
}

export function pluginMutationBlockedReason(params: {
  connected: boolean;
  hasAdminAccess: boolean;
  actorKind: "member" | "browser";
  mutationAllowed: boolean | undefined;
}): string | null {
  if (!params.connected) {
    return t("pluginsPage.connectToChange");
  }
  if (!params.hasAdminAccess) {
    return t(
      params.actorKind === "member"
        ? "pluginsPage.adminAccessRequired"
        : "pluginsPage.adminRequired",
    );
  }
  return params.mutationAllowed === false ? t("pluginsPage.changesDisabled") : null;
}

export function dictationInstall(result: PluginDiscoveryDetailResult | null | undefined) {
  const contracts = result?.detail.contracts;
  const ids = contracts?.selectDictationOnInstall;
  const provider = ids?.length === 1 ? ids[0] : undefined;
  if (!provider || !contracts?.realtimeTranscriptionProviders?.includes(provider)) {
    return undefined;
  }
  const download = contracts.downloadDictationModelOnInstall?.includes(provider) ?? false;
  return {
    approval: { provider, download },
    notice: t(download ? "pluginsPage.installDictationDownload" : "pluginsPage.installDictation", {
      provider,
    }),
  };
}

export function installRequestForDiscoveryDetail(
  result: PluginDiscoveryDetailResult,
): PluginInstallRequest | null {
  if (result.plugin.local.installed || result.plugin.local.action !== "install") {
    return null;
  }
  if (result.plugin.local.install) {
    return result.plugin.local.install;
  }
  const packageName = result.detail.packageName?.trim();
  return packageName ? { source: "clawhub", packageName } : null;
}

import type { ControlUiSettingsPlacement } from "../../../src/plugin-sdk/control-ui-settings.js";
import type { PluginManifestControlUiSettingsView } from "../../../src/plugins/manifest-types.js";
import type { ControlUiPluginDistribution } from "./control-ui-distribution.ts";
import type { ControlUiSettingsDistribution } from "./control-ui-settings-distribution.ts";

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const CHANNEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u;
const SETTING_LABEL = /^[\x21-\x7E](?:[\x20-\x7E]{0,78}[\x21-\x7E])?$/u;
const MAX_HOSTED_PLUGINS = 16;
const MAX_SETTINGS_VIEWS = 16;
const MAX_VIEW_SETTINGS = 200;

export type HostedControlUiPluginDistribution = ControlUiPluginDistribution & {
  activation?: "settings-only";
  settingsViews?: readonly PluginManifestControlUiSettingsView[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeSameOriginAsset(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("..") &&
    !/[\s\\]/u.test(value)
  );
}

function parseAssetList(value: unknown): string[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 64) {
    return null;
  }
  const assets: string[] = [];
  for (const item of value) {
    if (!isSafeSameOriginAsset(item)) {
      return null;
    }
    assets.push(item);
  }
  return assets;
}

function parseViewSettings(
  value: unknown,
): Readonly<Record<string, { readonly label: string }>> | null {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    return null;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_VIEW_SETTINGS) {
    return null;
  }
  const settings: Record<string, { readonly label: string }> = {};
  for (const [id, entry] of entries) {
    if (
      !id ||
      id.length > 200 ||
      !isRecord(entry) ||
      Object.keys(entry).length !== 1 ||
      typeof entry.label !== "string" ||
      !SETTING_LABEL.test(entry.label)
    ) {
      return null;
    }
    settings[id] = { label: entry.label };
  }
  return settings;
}

function parseSettingsPlacement(
  record: Record<string, unknown>,
): ControlUiSettingsPlacement | null {
  const { settings: _settings, ...place } = record;
  if (
    Object.keys(place).length === 2 &&
    record.section === "memory" &&
    (record.panel === "overview" || record.panel === "memories")
  ) {
    return { section: "memory", panel: record.panel };
  }
  if (
    Object.keys(place).length === 3 &&
    record.section === "channels" &&
    record.panel === "detail" &&
    typeof record.channelId === "string" &&
    CHANNEL_ID.test(record.channelId)
  ) {
    return { section: "channels", panel: "detail", channelId: record.channelId };
  }
  return null;
}

function parseSettingsViews(value: unknown): PluginManifestControlUiSettingsView[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SETTINGS_VIEWS) {
    return null;
  }
  const placements: PluginManifestControlUiSettingsView[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) {
      return null;
    }
    const placement = parseSettingsPlacement(item);
    if (!placement) {
      return null;
    }
    const key = JSON.stringify(placement);
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);
    const settings = parseViewSettings(item.settings);
    if (!settings) {
      return null;
    }
    placements.push({ ...placement, settings });
  }
  return placements;
}

function parseBundledDistribution(
  value: unknown,
): NonNullable<ControlUiPluginDistribution["bundledDistribution"]> | null {
  if (
    !isRecord(value) ||
    typeof value.packageName !== "string" ||
    !value.packageName.trim() ||
    typeof value.packageVersion !== "string" ||
    !value.packageVersion.trim()
  ) {
    return null;
  }
  return {
    packageName: value.packageName,
    packageVersion: value.packageVersion,
  };
}

function hasBundledDistributionIdentity(
  entry: Pick<ControlUiPluginDistribution, "bundledDistribution">,
): entry is {
  bundledDistribution: NonNullable<ControlUiPluginDistribution["bundledDistribution"]>;
} {
  return Boolean(
    entry.bundledDistribution &&
    typeof entry.bundledDistribution.packageName === "string" &&
    entry.bundledDistribution.packageName.trim() &&
    typeof entry.bundledDistribution.packageVersion === "string" &&
    entry.bundledDistribution.packageVersion.trim(),
  );
}

function settingsPlacementKey(placement: ControlUiSettingsPlacement): string {
  return placement.section === "channels"
    ? `channels:${placement.panel}:${placement.channelId}`
    : `${placement.section}:${placement.panel}`;
}

function parseEntry(raw: unknown): HostedControlUiPluginDistribution | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.pluginId !== "string" ||
    !SAFE_ID.test(raw.pluginId) ||
    typeof raw.revision !== "string" ||
    !SHA256_HEX.test(raw.revision) ||
    !isSafeSameOriginAsset(raw.entry)
  ) {
    return null;
  }
  if (raw.activation !== undefined && raw.activation !== "settings-only") {
    return null;
  }
  const styles = parseAssetList(raw.styles);
  const imports = parseAssetList(raw.imports);
  if (!styles || !imports) {
    return null;
  }
  const settingsViews = parseSettingsViews(raw.settingsViews);
  if (settingsViews === null) {
    return null;
  }
  if (raw.activation === "settings-only" && settingsViews.length === 0) {
    return null;
  }
  let bundledDistribution:
    | NonNullable<ControlUiPluginDistribution["bundledDistribution"]>
    | undefined;
  if (raw.bundledDistribution !== undefined) {
    const parsed = parseBundledDistribution(raw.bundledDistribution);
    if (!parsed) {
      return null;
    }
    bundledDistribution = parsed;
  }
  // Runtime overrides must include package identity matching controlUiPluginDistribution;
  // rejecting incomplete entries preserves any working bundled runtime distribution.
  // Settings-only distributions never activate at runtime and do not require package identity.
  if (raw.activation !== "settings-only" && !bundledDistribution) {
    return null;
  }
  return {
    pluginId: raw.pluginId,
    revision: raw.revision,
    ...(bundledDistribution ? { bundledDistribution } : {}),
    ...(raw.activation === "settings-only" ? { activation: "settings-only" } : {}),
    ...(settingsViews.length > 0 ? { settingsViews } : {}),
    entry: raw.entry,
    styles,
    imports,
  };
}

function runtimeDistributionIdentityKey(
  entry: Pick<ControlUiPluginDistribution, "pluginId" | "revision" | "bundledDistribution">,
): string | null {
  if (!hasBundledDistributionIdentity(entry)) {
    return null;
  }
  return JSON.stringify([
    entry.pluginId,
    entry.revision,
    entry.bundledDistribution.packageName,
    entry.bundledDistribution.packageVersion,
  ]);
}

/** Read host-injected runtime plugin distributions from `<html data-openclaw-hosted-plugins="...">`. */
export function readHostedPluginDistributions(
  rawAttribute?: string | null,
): HostedControlUiPluginDistribution[] {
  const raw =
    rawAttribute !== undefined
      ? rawAttribute
      : typeof document !== "undefined"
        ? document.documentElement?.getAttribute("data-openclaw-hosted-plugins")
        : null;
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > MAX_HOSTED_PLUGINS) {
      return [];
    }
    const result: HostedControlUiPluginDistribution[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const valid = parseEntry(item);
      if (!valid) {
        continue;
      }
      const dedupeKey =
        valid.activation === "settings-only"
          ? `settings-only:${valid.pluginId}`
          : `runtime:${runtimeDistributionIdentityKey(valid) ?? valid.pluginId}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        result.push(valid);
      }
    }
    return result;
  } catch {
    return [];
  }
}

/**
 * Merge host-injected runtime plugin distributions over build-time bundled entries.
 *
 * Only valid runtime distributions (excluding `settings-only` entries and carrying
 * `bundledDistribution` package identity required by `controlUiPluginDistribution`)
 * enter the runtime inventory. A host entry replaces a bundled entry only on an exact
 * complete-identity match (`pluginId`, `revision`, `packageName`, `packageVersion`)
 * and is placed ahead of preserved bundled candidates so non-matching host revisions
 * or package versions never evict a working bundled distribution.
 */
export function mergeHostedPluginDistributions(
  bundled: readonly ControlUiPluginDistribution[],
  rawAttribute?: string | null,
): readonly ControlUiPluginDistribution[] {
  const hosted = readHostedPluginDistributions(rawAttribute);
  if (!hosted.length) {
    return bundled;
  }
  const runtimeEntries: ControlUiPluginDistribution[] = [];
  const exactOverrides = new Set<string>();
  for (const item of hosted) {
    if (item.activation === "settings-only" || !hasBundledDistributionIdentity(item)) {
      continue;
    }
    const key = runtimeDistributionIdentityKey(item);
    if (!key) {
      continue;
    }
    exactOverrides.add(key);
    runtimeEntries.push({
      pluginId: item.pluginId,
      revision: item.revision,
      bundledDistribution: item.bundledDistribution,
      entry: item.entry,
      styles: item.styles,
      imports: item.imports,
    });
  }
  if (!runtimeEntries.length) {
    return bundled;
  }
  const preservedBundled = bundled.filter((entry) => {
    const key = runtimeDistributionIdentityKey(entry);
    return key === null || !exactOverrides.has(key);
  });
  return [...runtimeEntries, ...preservedBundled];
}

/**
 * Merge host-injected Settings view distributions over build-time bundled entries.
 *
 * Host entries declaring `settingsViews` can replace a bundled Settings distribution
 * with the same `pluginId` or register unclaimed Settings placements. Host entries
 * without `settingsViews` preserve existing bundled Settings distributions, and entries
 * colliding on a placement owned by another `pluginId` are rejected to preserve the
 * single-owner invariant in `loadPackagedSettingsView`.
 */
export function mergeHostedSettingsDistributions(
  bundled: readonly ControlUiSettingsDistribution[],
  rawAttribute?: string | null,
): readonly ControlUiSettingsDistribution[] {
  const hosted = readHostedPluginDistributions(rawAttribute);
  if (!hosted.length) {
    return bundled;
  }
  const bundledOwnerByPlacement = new Map<string, string>();
  for (const entry of bundled) {
    for (const view of entry.settingsViews) {
      bundledOwnerByPlacement.set(settingsPlacementKey(view), entry.pluginId);
    }
  }
  const claimedPlacements = new Set<string>();
  const replacedPluginIds = new Set<string>();
  const settingsEntries: ControlUiSettingsDistribution[] = [];
  for (const item of hosted) {
    if (!item.settingsViews?.length || replacedPluginIds.has(item.pluginId)) {
      continue;
    }
    const keys = item.settingsViews.map(settingsPlacementKey);
    const collidesWithOtherOwner = keys.some((key) => {
      if (claimedPlacements.has(key)) {
        return true;
      }
      const bundledOwner = bundledOwnerByPlacement.get(key);
      return bundledOwner !== undefined && bundledOwner !== item.pluginId;
    });
    if (collidesWithOtherOwner) {
      continue;
    }
    for (const key of keys) {
      claimedPlacements.add(key);
    }
    replacedPluginIds.add(item.pluginId);
    settingsEntries.push({
      pluginId: item.pluginId,
      entry: item.entry,
      styles: item.styles,
      settingsViews: item.settingsViews,
    });
  }
  if (!settingsEntries.length) {
    return bundled;
  }
  return [...bundled.filter((entry) => !replacedPluginIds.has(entry.pluginId)), ...settingsEntries];
}

const hydratedDistributions = new WeakSet<readonly ControlUiPluginDistribution[]>();

/**
 * Merge host-injected runtime plugin distributions into a mutable inventory
 * array in place, at most once per inventory reference.
 */
export function hydrateHostedPluginDistributions(
  target: ControlUiPluginDistribution[],
  rawAttribute?: string | null,
): void {
  if (hydratedDistributions.has(target)) {
    return;
  }
  hydratedDistributions.add(target);
  const merged = mergeHostedPluginDistributions(target, rawAttribute);
  if (merged !== target) {
    target.splice(0, target.length, ...merged);
  }
}

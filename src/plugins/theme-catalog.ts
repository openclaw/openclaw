import { createHash } from "node:crypto";
import type { ThemeArtwork, ThemeCatalogEntry } from "../../packages/gateway-protocol/src/theme.js";
import { buildControlUiResourcePath } from "../gateway/control-ui-resource-routes.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { getProcessGatewayPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";

const catalogByPlugin = new WeakMap<PluginManifestRecord, ThemeCatalogEntry[]>();

function currentSnapshot() {
  return getProcessGatewayPluginMetadataSnapshot() ?? getCurrentPluginMetadataSnapshot();
}

function pluginThemes(plugin: PluginManifestRecord): ThemeCatalogEntry[] {
  const cached = catalogByPlugin.get(plugin);
  if (cached) {
    return cached;
  }
  const themes: ThemeCatalogEntry[] = [];
  for (const { id, definition, artwork } of plugin.themeDefinitions ?? []) {
    const resourceUrl = (kind: PluginThemeArtworkKind, artId: string, content: string) => {
      const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
      return `${buildControlUiResourcePath("pluginThemeArt", "", plugin.id, [id, kind, artId])}?v=${hash}`;
    };
    const projected: ThemeArtwork | undefined = artwork
      ? {
          ...(artwork.icons
            ? {
                icons: Object.fromEntries(
                  Object.entries(artwork.icons).map(([artId, art]) => [
                    artId,
                    { url: resourceUrl("icon", artId, art.svg) },
                  ]),
                ),
              }
            : {}),
          ...(artwork.hats
            ? {
                hats: Object.fromEntries(
                  Object.entries(artwork.hats).map(([artId, art]) => [
                    artId,
                    { url: resourceUrl("hat", artId, art.svg) },
                  ]),
                ),
              }
            : {}),
          ...(artwork.critters
            ? {
                critters: Object.fromEntries(
                  Object.entries(artwork.critters).map(([artId, { svg, ...metadata }]) => [
                    artId,
                    { url: resourceUrl("critter", artId, svg), ...metadata },
                  ]),
                ),
              }
            : {}),
          ...(artwork.backgrounds
            ? {
                backgrounds: Object.fromEntries(
                  Object.entries(artwork.backgrounds).map(([mode, { base64 }]) => [
                    mode,
                    { url: resourceUrl("background", mode, base64) },
                  ]),
                ),
              }
            : {}),
        }
      : undefined;
    themes.push({
      id: `${plugin.id}/${id}`,
      name: definition.name,
      description: definition.description,
      ...(definition.mascot !== undefined ? { mascot: definition.mascot } : {}),
      ...(definition.brandName !== undefined ? { brandName: definition.brandName } : {}),
      ...(definition.brandIcon !== undefined ? { brandIcon: definition.brandIcon } : {}),
      ...(definition.workingIndicator !== undefined
        ? { workingIndicator: definition.workingIndicator }
        : {}),
      ...(definition.lobsterdex !== undefined ? { lobsterdex: definition.lobsterdex } : {}),
      ...(definition.communityLinks !== undefined
        ? { communityLinks: definition.communityLinks }
        : {}),
      ...(definition.workingPhrases !== undefined
        ? { workingPhrases: definition.workingPhrases }
        : {}),
      ...(definition.critters !== undefined ? { critters: definition.critters } : {}),
      ...(definition.avatarHat !== undefined ? { avatarHat: definition.avatarHat } : {}),
      ...(projected ? { artwork: projected } : {}),
      source: "plugin",
      pluginId: plugin.id,
      modes: (["light", "dark"] as const).filter((mode) => Boolean(definition[mode])),
      definition,
    });
  }
  catalogByPlugin.set(plugin, themes);
  return themes;
}

export type PluginThemeArtworkKind = "icon" | "hat" | "critter" | "background";

export function resolvePluginThemeArtwork(
  pluginId: string,
  themeId: string,
  kind: PluginThemeArtworkKind,
  artId: string,
): { sourceName: string; body: Buffer } | undefined {
  const snapshot = currentSnapshot();
  if (!snapshot?.index.plugins.some((plugin) => plugin.pluginId === pluginId && plugin.enabled)) {
    return undefined;
  }
  const theme = snapshot.plugins
    .find((plugin) => plugin.id === pluginId)
    ?.themeDefinitions?.find((entry) => entry.id === themeId);
  if (kind === "background") {
    const background =
      artId === "light" || artId === "dark" ? theme?.artwork?.backgrounds?.[artId] : undefined;
    return background
      ? { sourceName: "theme-background", body: Buffer.from(background.base64, "base64") }
      : undefined;
  }
  const artwork =
    kind === "icon"
      ? theme?.artwork?.icons
      : kind === "hat"
        ? theme?.artwork?.hats
        : theme?.artwork?.critters;
  const svg = artwork && Object.hasOwn(artwork, artId) ? artwork[artId]?.svg : undefined;
  return svg ? { sourceName: "theme-art.svg", body: Buffer.from(svg, "utf8") } : undefined;
}

export function listPluginThemes(): ThemeCatalogEntry[] {
  const snapshot = currentSnapshot();
  if (!snapshot) {
    return [];
  }
  const enabled = new Set(
    snapshot.index.plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.pluginId),
  );
  return snapshot.plugins
    .flatMap((plugin) => (enabled.has(plugin.id) ? pluginThemes(plugin) : []))
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

export function findPluginTheme(id: string): ThemeCatalogEntry | undefined {
  const snapshot = currentSnapshot();
  const pluginId = id.slice(0, id.lastIndexOf("/"));
  if (!snapshot?.index.plugins.some((plugin) => plugin.pluginId === pluginId && plugin.enabled)) {
    return undefined;
  }
  const plugin = snapshot.plugins.find((candidate) => candidate.id === pluginId);
  return plugin ? pluginThemes(plugin).find((theme) => theme.id === id) : undefined;
}

import fs from "node:fs";
import path from "node:path";

const extensionsUrl = "https://github.com/openclaw/openclaw/blob/main/extensions/";
const fabricTerms =
  "The [Microsoft Fabric Assets License Agreement](https://aka.ms/fluentui-assets-license) limits use of Fabric assets to the specified Microsoft integrations and illustrations of those integrations. Its visual guidelines and [Microsoft trademark guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks) apply. It is not a general redistribution or sublicensing grant.";

// Exceptions identify a particular asset, not a license for the whole plugin or even both icons.
const additionalNotices: Record<string, string> = {
  "diagnostics-otel":
    "OpenTelemetry logo, OpenTelemetry project (Cloud Native Computing Foundation). The monochrome activity icon uses the single-path rendition distributed by Simple Icons 16.31.0, with its geometry retained and fill set to currentColor. The [per-icon record](https://unpkg.com/simple-icons@16.31.0/data/simple-icons.json) credits the [OpenTelemetry artwork](https://cncf-branding.netlify.app/projects/opentelemetry/) under [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). The PNG is a separate rasterization of the official color vector, centered on a white tile. The [CNCF artwork policy](https://github.com/cncf/artwork/blob/831f27a0cf4227b1b76a28ff51a9f4127a2195ec/LICENSE.md) refers use of project marks to the [Linux Foundation trademark guidelines](https://www.linuxfoundation.org/legal/trademark-usage); neither CC BY nor this notice grants trademark rights or implies endorsement.",
  msteams:
    "The [Simple Icons 11.15.0 record for Microsoft Teams](https://cdn.jsdelivr.net/npm/simple-icons@11.15.0/_data/simple-icons.json) identifies the Fabric terms for the activity icon. The PNG is separately sourced Microsoft artwork. " +
    fabricTerms,
  "teams-meetings":
    "The Microsoft Teams tile is byte-identical to the msteams tile; the source ledger also identifies Microsoft's Fabric CDN. The video-camera activity glyph is separate. " +
    fabricTerms,
  "nextcloud-talk":
    "The [Nextcloud Talk source declaration](https://github.com/nextcloud/spreed/blob/main/REUSE.toml) credits Nextcloud GmbH and assigns img/app.svg (the tile source) [LicenseRef-NextcloudTrademarks](https://github.com/nextcloud/spreed/blob/main/LICENSES/LicenseRef-NextcloudTrademarks.txt), not the repository-wide software license. Nextcloud and its logo are registered trademarks of Nextcloud GmbH. The activity icon is the separate Nextcloud mark from Simple Icons 16.31.0. See the [Nextcloud trademark guidelines](https://nextcloud.com/trademarks/).",
  nostr:
    "The Nostr tile source publishes its own [CC0 1.0 dedication](https://github.com/mbarulli/nostr-logo/blob/main/LICENSE).",
  longcat:
    "The LongCat team at Meituan supplied the official mark with permission to use it here. This is not a general sublicense for downstream use of the mark.",
  requesty:
    "The Requesty team supplied the official mark with permission to use it here. This is not a general sublicense for downstream use of the mark.",
};

/** Render the package's own source row, leaving the license notices embedded in its SVGs intact. */
export function renderPluginNpmArtworkNotice(
  repoRoot: string,
  pluginDir: string,
): string | undefined {
  const extensions = path.join(repoRoot, "extensions");
  const ledger = path.join(extensions, "ICON_SOURCES.md");
  if (
    !fs.existsSync(ledger) ||
    !fs.existsSync(path.join(extensions, pluginDir, "assets/icon.png"))
  ) {
    return undefined;
  }
  const lines = fs.readFileSync(ledger, "utf8").split("\n");
  const row = lines.find((line) => line.split("|")[1]?.trim() === pluginDir);
  const [, , source, preparation] = row?.split("|") ?? [];
  if (!source?.trim() || !preparation?.trim()) {
    // Older candidates and private plugins need not have a recorded tile source.
    return undefined;
  }
  // Ledger links are relative to extensions/, not the unpacked plugin directory.
  const provenance = `${source.trim()}. ${preparation.trim()}`
    .replace(/\]\[([^\]]+)\]/gu, (_, id: string) => {
      const definition = lines.find((line) => line.startsWith(`[${id}]: `));
      if (!definition) {
        throw new Error(`Missing icon source reference [${id}] for ${pluginDir}`);
      }
      return `](${definition.slice(id.length + 4).trim()})`;
    })
    .replace(/\]\(([^)]+)\)/gu, (_, href: string) => `](${new URL(href, extensionsUrl).href})`);
  return (
    [
      "# Artwork notices",
      `**Package tile (assets/icon.png):** ${provenance}`,
      `**Activity artwork (assets/activity.svg):** See the source and license comments in the packaged SVG where present, and the [activity icon source ledger](${extensionsUrl}ACTIVITY_ICON_SOURCES.md).`,
      additionalNotices[pluginDir],
      "Third-party names and marks remain their owners’ property. The plugin’s software license does not relicense third-party artwork. A source link, a trademark attribution, or an icon collection’s CC0 dedication does not establish permission to reuse the underlying mark.",
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

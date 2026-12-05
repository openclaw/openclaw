import fs from "node:fs";
import path from "node:path";

const extensionsUrl = "https://github.com/openclaw/openclaw/blob/main/extensions/";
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
  const cells = row?.split("|");
  const source = cells?.[2]?.trim();
  const preparation = cells?.[3]?.trim();
  if (!source || !preparation) {
    // Older candidates and private plugins need not have a recorded tile source.
    return undefined;
  }
  // Ledger links are relative to extensions/, not the unpacked plugin directory.
  const provenance = `${source}. ${preparation}`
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
      "Third-party names and marks remain their owners’ property. The plugin’s software license does not relicense third-party artwork. A source link, a trademark attribution, or an icon collection’s CC0 dedication does not establish permission to reuse the underlying mark.",
    ].join("\n\n") + "\n"
  );
}

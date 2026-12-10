import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDefaultClawHubBaseUrl } from "../infra/clawhub-client.js";
import { scanInstalledApps } from "../infra/installed-apps.js";
import { encodePluginDiscoveryId } from "../plugins/catalog-discovery.js";
import { resolveInstalledPluginIndexInstallOwner } from "../plugins/installed-plugin-index-install-owner.js";
import { createInstalledPluginOwnershipResolver } from "../plugins/installed-plugin-package-ownership.js";
import { resolveManagedPluginMetadata } from "../plugins/management-service.js";
import { resolveTrustedOfficialClawHubPackageName } from "../plugins/official-external-install-records.js";
import {
  getFeedEntryInstallCandidateRecords,
  parseOfficialExternalPluginCatalogEntries,
} from "../plugins/official-external-plugin-catalog-source.js";
import { loadConfiguredHostedOfficialExternalPluginCatalogEntries } from "../plugins/official-external-plugin-catalog.js";
import {
  CLAWHUB_RECOMMENDATION_LIMIT,
  type ClawHubRecommendation,
} from "../shared/clawhub-recommendations.js";
import type { GatewayClient } from "./server-methods/client-types.js";

// Apps a person connects for their own work. Channels, models, voice, developer tools and the
// rest never get a welcome card, whatever is installed.
const welcomeCategories = new Set([
  "documents-files",
  "productivity",
  "inbox-collaboration",
  "scheduling",
]);
const trailingAppWords = new Set(["us", "app", "desktop"]);
const genericLeadingWords = new Set(["google", "microsoft", "apple", "amazon"]);

function nameWords(name: string): string[] {
  const words = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  while (words.length > 1 && trailingAppWords.has(words.at(-1)!)) {
    words.pop();
  }
  return words;
}

/** "Notion Calendar" matches Notion; "Google Chrome" does not match a plugin named Google. */
function namesMatch(left: readonly string[], right: readonly string[]): boolean {
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  return (
    short.length > 0 &&
    short.every((word, index) => word === long[index]) &&
    (short.length === long.length || short.length > 1 || !genericLeadingWords.has(short[0]!))
  );
}

export async function buildWelcomePluginRecommendations(params: {
  config: OpenClawConfig;
  client: GatewayClient | null;
  localMacCards?: boolean;
}): Promise<ClawHubRecommendation[]> {
  const { client } = params;
  if (
    params.localMacCards !== true ||
    process.platform !== "darwin" ||
    client?.internal?.isLocalClient !== true ||
    client.internal.authenticatedOperator !== true ||
    client.connect.client.id !== GATEWAY_CLIENT_IDS.MACOS_APP ||
    client.connect.client.mode !== GATEWAY_CLIENT_MODES.UI ||
    !isDefaultClawHubBaseUrl()
  ) {
    return [];
  }
  try {
    const found = await raceWithTimeout(
      Promise.all([
        scanInstalledApps(),
        loadConfiguredHostedOfficialExternalPluginCatalogEntries(),
      ]),
      2500,
      () => undefined,
    );
    if (!found) {
      return [];
    }
    const [inventory, catalog] = found;
    if (inventory.status !== "ok" || catalog.source !== "hosted") {
      return [];
    }
    const apps = inventory.apps.map((app) => nameWords(app.label));
    const entries = parseOfficialExternalPluginCatalogEntries(catalog.feed);
    const matches = entries
      .flatMap((entry) => {
        const packageName = entry.id;
        const title = entry.title?.trim();
        if (
          !packageName ||
          !title ||
          entry.type !== "plugin" ||
          (entry.kind !== undefined && entry.kind !== "plugin") ||
          entry.state !== "available" ||
          entry.publisher?.id !== "openclaw" ||
          entry.publisher.trust !== "official" ||
          // A feed without categories cannot say what is a channel, so it offers no cards.
          !Array.isArray(entry.categories) ||
          !entry.categories.some((category) => welcomeCategories.has(category))
        ) {
          return [];
        }
        const candidates = getFeedEntryInstallCandidateRecords(entry);
        const words = nameWords(title);
        if (
          candidates.length !== 1 ||
          candidates[0]?.sourceRef !== "public-clawhub" ||
          candidates[0].package !== packageName ||
          !apps.some((app) => namesMatch(app, words)) ||
          entries.some(
            (other) =>
              other !== entry &&
              (other.id === packageName ||
                getFeedEntryInstallCandidateRecords(other).some(
                  (candidate) => candidate.package === packageName,
                )),
          )
        ) {
          return [];
        }
        return [
          {
            packageName,
            name: title,
            description: entry.description,
            // Published counts are non-negative; an unknown count ranks below a measured zero.
            popularity: entry.downloads ?? -1,
          },
        ];
      })
      .toSorted(
        (left, right) =>
          right.popularity - left.popularity ||
          left.name.localeCompare(right.name, "en", { sensitivity: "base" }),
      );
    if (!matches.length) {
      return [];
    }
    const { index } = resolveManagedPluginMetadata(params.config, process.env);
    const ownership = createInstalledPluginOwnershipResolver(index);
    const cards = matches.flatMap(({ packageName, name, description }): ClawHubRecommendation[] => {
      const localRows = index.plugins.filter((row) => {
        const owner = resolveInstalledPluginIndexInstallOwner(row);
        return (
          row.packageName === packageName ||
          (owner && index.installRecords[owner]?.clawhubPackage === packageName)
        );
      });
      const local = localRows[0];
      if (local) {
        const owner = ownership.resolvePackage(local.pluginId);
        if (
          localRows.length !== 1 ||
          !owner.ok ||
          resolveTrustedOfficialClawHubPackageName(owner.value.installRecord) !== packageName ||
          (local.packageName && local.packageName !== packageName)
        ) {
          return [];
        }
      }
      return [
        {
          type: "clawhub",
          kind: "plugin",
          id: encodePluginDiscoveryId(packageName),
          name,
          ...(description ? { description: truncateUtf16Safe(description, 240) } : {}),
          official: true,
          installed: Boolean(local),
          ...(local ? { pluginId: local.pluginId } : {}),
          loadOn: "interaction",
        },
      ];
    });
    return cards.slice(0, CLAWHUB_RECOMMENDATION_LIMIT);
  } catch {
    return [];
  }
}

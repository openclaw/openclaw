import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { z } from "zod";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { joinClawHubPluginCatalog } from "../../plugins/catalog-discovery.js";
import {
  registerClawHubCatalogIconUrls,
  resolveClawHubCatalogIconUrl,
} from "../../plugins/catalog-icon-registry.js";
import { listManagedPlugins } from "../../plugins/management-service.js";
import {
  CLAWHUB_RECOMMENDATION_LIMIT,
  type ClawHubRecommendation,
} from "../../shared/clawhub-recommendations.js";
import { escapeRegExp } from "../../shared/regexp.js";
import { prepareWorkspaceSkillStatus } from "../../skills/discovery/status.js";
import {
  ClawHubRequestError,
  resolveClawHubBaseUrl,
  resolveClawHubImageUrl,
} from "../clawhub-client.js";
import {
  fetchClawHubPluginCatalog,
  fetchClawHubPluginDetail,
  type ClawHubPluginCatalogEntry,
} from "../clawhub-plugin-catalog.js";
import { searchClawHubSkills } from "../clawhub-skills.js";

const requestSchema = z.union(
  [
    z
      .object({
        query: z.string().trim().min(1).max(160),
        kind: z.enum(["app", "plugin", "skill"]).optional(),
      })
      .strict(),
    // npm caps package names at 214 characters.
    z.object({ plugin: z.string().trim().min(1).max(214) }).strict(),
  ],
  {
    error:
      "ClawHub cards take either query (with optional kind) to search, or plugin alone to name one exact plugin package.",
  },
);

// Search ranks descriptions too. Inspect a page of candidates before applying the chat card cap.
const PLUGIN_SEARCH_LIMIT = 20;

function pluginCards(
  remote: readonly ClawHubPluginCatalogEntry[],
  local: Awaited<ReturnType<typeof listManagedPlugins>>,
): ClawHubRecommendation[] {
  registerClawHubCatalogIconUrls(remote.map((entry) => entry.iconUrl));
  return joinClawHubPluginCatalog({ remote, local }).map((entry) => ({
    type: "clawhub",
    kind: "plugin",
    id: entry.id,
    name: truncateUtf16Safe(entry.catalog.name, 120),
    description: entry.catalog.summary ? truncateUtf16Safe(entry.catalog.summary, 240) : undefined,
    iconUrl: entry.catalog.imageUrl
      ? resolveClawHubCatalogIconUrl(entry.catalog.imageUrl)
      : undefined,
    installed: entry.local.installed,
    official: entry.catalog.official,
    pluginId: entry.local.pluginId,
  }));
}

function normalizedAppName(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

export async function resolveClawHubRecommendations(params: {
  request: unknown;
  config: OpenClawConfig;
  agentId?: string;
  workspaceDir?: string;
}): Promise<{ cards: ClawHubRecommendation[]; text: string; appReplyText?: string }> {
  const request = requestSchema.parse(params.request);
  const unavailable = {
    cards: [],
    text: "ClawHub recommendations are unavailable right now, so I could not verify a matching capability or its installation status. Please try again.",
  };
  let cards: ClawHubRecommendation[] = [];
  let appReplyText: string | undefined;
  if ("plugin" in request) {
    // The plugin detail route answers 404 for unknown names and for packages that are not plugins.
    const found = await Promise.all([
      fetchClawHubPluginDetail({ packageName: request.plugin }),
      listManagedPlugins({ config: params.config }),
    ]).catch((error: unknown) =>
      error instanceof ClawHubRequestError && error.status === 404
        ? ("missing" as const)
        : undefined,
    );
    if (!found) {
      return unavailable;
    }
    if (found !== "missing") {
      cards = pluginCards([found[0]], found[1]);
    }
  } else if (request.kind !== "skill") {
    const query = request.query.replace(/^install\s+/iu, "");
    const found = await Promise.all([
      fetchClawHubPluginCatalog({
        query,
        intent: "official",
        limit: PLUGIN_SEARCH_LIMIT,
      }),
      listManagedPlugins({ config: params.config }),
    ]).catch(() => undefined);
    if (!found) {
      return unavailable;
    }
    const [catalog, local] = found;
    const queryName = normalizedAppName(query);
    const connection = catalog.connections?.find(({ app }) =>
      [app.name, app.slug].some((name) => normalizedAppName(name) === queryName),
    );
    // A named app is not a general capability search. Retain the distinction on old registries.
    const appName =
      connection?.app.name ??
      (request.kind === "app" || query !== request.query ? query : undefined);
    const title =
      appName &&
      new RegExp(
        `(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(normalizedAppName(appName))}(?=$|[^\\p{L}\\p{M}\\p{N}])`,
        "u",
      );
    cards = pluginCards(
      catalog.items
        .filter(
          (item) =>
            item.isOfficial &&
            (!title ||
              // With no published title ClawHub sends the literal package name as displayName.
              (item.displayName !== item.packageName &&
                title.test(normalizedAppName(item.displayName)))),
        )
        .slice(0, CLAWHUB_RECOMMENDATION_LIMIT),
      local,
    );
    if (appName && !cards.length) {
      // The detail reader verifies the requested package identity and installable family.
      const details = await Promise.allSettled(
        (connection?.connectors ?? []).map(({ packageName }) =>
          fetchClawHubPluginDetail({ packageName }),
        ),
      );
      const incomplete =
        catalog.connectionsIncomplete || details.some((detail) => detail.status === "rejected");
      const connectors = pluginCards(
        details.flatMap((detail) =>
          detail.status === "fulfilled" && detail.value.isOfficial ? [detail.value] : [],
        ),
        local,
      );
      cards = connectors.filter((card) => !card.installed).slice(0, CLAWHUB_RECOMMENDATION_LIMIT);
      const installed = connectors.filter((card) => card.installed);
      const searched =
        catalog.items.length >= PLUGIN_SEARCH_LIMIT
          ? ` in the first ${PLUGIN_SEARCH_LIMIT} results`
          : "";
      const notes = [`No official plugin with “${appName}” in its title was returned${searched}.`];
      if (cards.length) {
        const names = new Intl.ListFormat("en").format(cards.map((card) => card.name));
        notes.push(
          `${names} can connect ${appName}. Install ${cards.length === 1 ? "it" : "one of these connectors"} to continue.`,
        );
      } else if (installed.length) {
        const names = new Intl.ListFormat("en").format(installed.map((card) => card.name));
        notes.push(
          `${names} ${installed.length === 1 ? "is" : "are"} already installed and can connect ${appName}.`,
        );
      } else if (catalog.connections && !incomplete) {
        notes.push("No verified connector was returned.");
      }
      if (incomplete) {
        notes.push("ClawHub could not check all app connections; try again.");
      }
      appReplyText = notes.join(" ");
    } else if (!cards.length && catalog.connectionsIncomplete) {
      appReplyText = `ClawHub could not check all app connections for “${query}”; try again.`;
    }
  }
  if (
    !("plugin" in request) &&
    (request.kind === undefined || request.kind === "skill") &&
    (cards.length === 0 || appReplyText) &&
    cards.length < CLAWHUB_RECOMMENDATION_LIMIT
  ) {
    const remote = await searchClawHubSkills({ query: request.query, limit: 20 }).catch(
      () => undefined,
    );
    if (!remote && !appReplyText) {
      return unavailable;
    }
    const official = (remote ?? [])
      .filter((entry) => entry.official === true && !entry.installOnly)
      .slice(0, CLAWHUB_RECOMMENDATION_LIMIT - cards.length);
    if (official.length > 0 && !params.workspaceDir) {
      throw new Error("ClawHub skill recommendations require the current agent workspace.");
    }
    const local =
      params.workspaceDir && official.length > 0
        ? (
            await prepareWorkspaceSkillStatus(params.workspaceDir, {
              config: params.config,
              agentId: params.agentId,
            })
          ).report.skills
        : [];
    const skills: ClawHubRecommendation[] = official.map((entry) => ({
      type: "clawhub",
      kind: "skill",
      registry: resolveClawHubBaseUrl(),
      id: entry.installRef,
      skillRef: entry.installRef,
      name: truncateUtf16Safe(entry.displayName, 120),
      description: entry.summary ? truncateUtf16Safe(entry.summary, 240) : undefined,
      iconUrl: resolveClawHubImageUrl(entry.icon),
      installed: local.some((skill) => {
        const link = skill.clawhub;
        return (
          link?.valid === true &&
          !link.requestedReference &&
          link.registry === resolveClawHubBaseUrl() &&
          `@${link.ownerHandle}/${link.slug}` === entry.installRef
        );
      }),
      official: true,
    }));
    registerClawHubCatalogIconUrls(skills.map((card) => card.iconUrl));
    cards.push(...skills);
  }
  return {
    cards,
    ...(appReplyText ? { appReplyText } : {}),
    text:
      cards.length > 0 || appReplyText
        ? [
            appReplyText,
            ...cards.map(
              (card) => `${card.name}: ${card.installed ? "Installed" : "Available to install"}.`,
            ),
          ]
            .filter(Boolean)
            .join("\n")
        : "plugin" in request
          ? `No ClawHub plugin named “${request.plugin}” was found, so no card is shown. Check the exact package name, or search by capability instead.`
          : `No official ClawHub ${request.kind ?? "plugin or skill"} match was returned for “${request.query}”. Try a more specific capability name.`,
  };
}

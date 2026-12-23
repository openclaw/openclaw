import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { z } from "zod";
import { pluginCatalogRouteSuffix } from "../../../packages/plugin-package-contract/src/catalog-route.js";
import { resolveControlUiLinkLocation } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { joinClawHubPluginCatalog } from "../../plugins/catalog-discovery.js";
import {
  registerClawHubCatalogIconUrls,
  resolveClawHubCatalogIconUrl,
} from "../../plugins/catalog-icon-registry.js";
import { listManagedPlugins } from "../../plugins/management-service.js";
import {
  CLAWHUB_RECOMMENDATION_LIMIT,
  CLAWHUB_SKILL_REFERENCE,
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
import { fetchClawHubSkillDetail, searchClawHubSkills } from "../clawhub-skills.js";

const requestSchema = z.union(
  [
    z
      .object({
        query: z.string().trim().min(1).max(160),
        kind: z.enum(["app", "plugin", "skill"]).optional(),
      })
      .strict(),
    z.object({ plugin: z.string().trim().min(1).max(214) }).strict(),
    z.object({ skill: z.string().trim().regex(CLAWHUB_SKILL_REFERENCE) }).strict(),
  ],
  {
    error:
      "ClawHub cards take either query (with optional kind) to search, or plugin or skill alone to name one exact package.",
  },
);

const APP_TITLE_SEARCH_LIMIT = 20;
const SKILL_SEARCH_LIMIT = 20;

type ClawHubRecommendationResult = {
  cards: ClawHubRecommendation[];
  text: string;
  notice?: string;
};

type SkillEntry = {
  installRef: string;
  displayName: string;
  summary?: string | null;
  icon?: string | null;
  official?: boolean;
};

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

async function skillCards(
  entries: readonly SkillEntry[],
  params: { config: OpenClawConfig; agentId?: string; workspaceDir?: string },
): Promise<ClawHubRecommendation[]> {
  if (entries.length === 0) {
    return [];
  }
  if (!params.workspaceDir) {
    throw new Error("ClawHub skill recommendations require the current agent workspace.");
  }
  const registry = resolveClawHubBaseUrl();
  const local = (
    await prepareWorkspaceSkillStatus(params.workspaceDir, {
      config: params.config,
      agentId: params.agentId,
    })
  ).report.skills;
  const cards = entries.map((entry): ClawHubRecommendation => ({
    type: "clawhub",
    kind: "skill",
    registry,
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
        link.registry === registry &&
        `@${link.ownerHandle}/${link.slug}` === entry.installRef
      );
    }),
    official: entry.official === true,
  }));
  registerClawHubCatalogIconUrls(cards.map((card) => card.iconUrl));
  return cards;
}

function normalizedAppName(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function missing(error: unknown): "missing" | undefined {
  return error instanceof ClawHubRequestError && error.status === 404 ? "missing" : undefined;
}

export async function resolveClawHubRecommendations(params: {
  request: unknown;
  config: OpenClawConfig;
  agentId?: string;
  workspaceDir?: string;
}): Promise<ClawHubRecommendationResult> {
  const request = requestSchema.parse(params.request);
  const unavailable = {
    cards: [],
    text: "ClawHub recommendations are unavailable. OpenClaw couldn’t verify any matches or their installation status. Try again.",
  };
  let cards: ClawHubRecommendation[] = [];
  let notice: string | undefined;
  if ("plugin" in request || "skill" in request) {
    if ("plugin" in request) {
      const found = await Promise.all([
        fetchClawHubPluginDetail({ packageName: request.plugin }),
        listManagedPlugins({ config: params.config }),
      ]).catch(missing);
      if (!found) {
        return unavailable;
      }
      if (found !== "missing") {
        cards = pluginCards([found[0]], found[1]);
      }
    } else {
      const [ownerHandle = "", slug = ""] = request.skill.slice(1).split("/");
      const found = await fetchClawHubSkillDetail({ slug, ownerHandle }).catch(missing);
      if (!found) {
        return unavailable;
      }
      if (found !== "missing" && found.skill) {
        cards = await skillCards(
          [
            {
              installRef: `@${found.owner?.handle ?? ownerHandle}/${found.skill.slug}`,
              displayName: found.skill.displayName,
              summary: found.skill.summary,
              icon: found.skill.icon,
              official: found.skill.isOfficial === true,
            },
          ],
          params,
        );
      }
    }
    const [card] = cards;
    if (card && !card.official && !card.installed) {
      notice = `${card.name} is a community package. Review it before you install it.`;
    }
  } else {
    const query = request.query.replace(/^install\s+/iu, "");
    const app = request.kind === "app";
    const limit = app ? APP_TITLE_SEARCH_LIMIT : CLAWHUB_RECOMMENDATION_LIMIT;
    let appName: string | undefined;
    let bounded = false;
    const plugins = async (official: boolean) => {
      const found = await Promise.all([
        fetchClawHubPluginCatalog({ query, intent: official ? "official" : "all", limit }),
        listManagedPlugins({ config: params.config }),
      ]).catch(() => undefined);
      if (!found) {
        return undefined;
      }
      const [catalog, local] = found;
      if (app) {
        appName ??= catalog.connections?.[0]?.app.name ?? query;
        bounded ||= catalog.items.length >= limit;
      }
      const title =
        appName &&
        new RegExp(
          `(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(normalizedAppName(appName))}(?=$|[^\\p{L}\\p{M}\\p{N}])`,
          "u",
        );
      return pluginCards(
        catalog.items
          .filter(
            (item) =>
              item.isOfficial === official &&
              (!title ||
                (item.displayName !== item.packageName &&
                  title.test(normalizedAppName(item.displayName)))),
          )
          .slice(0, CLAWHUB_RECOMMENDATION_LIMIT),
        local,
      );
    };
    let remoteSkills: Awaited<ReturnType<typeof searchClawHubSkills>> | undefined;
    const skills = async (official: boolean) => {
      remoteSkills ??= await searchClawHubSkills({
        query: request.query,
        limit: SKILL_SEARCH_LIMIT,
      }).catch(() => undefined);
      return (
        remoteSkills &&
        (await skillCards(
          remoteSkills
            .filter(
              (entry) =>
                (entry.official === true) === official &&
                !entry.installOnly &&
                CLAWHUB_SKILL_REFERENCE.test(entry.installRef),
            )
            .slice(0, CLAWHUB_RECOMMENDATION_LIMIT),
          params,
        ))
      );
    };
    const wanted = app ? "plugin" : (request.kind ?? "plugin or skill");
    for (const official of [true, false]) {
      if (request.kind !== "skill") {
        const found = await plugins(official);
        if (!found) {
          return unavailable;
        }
        cards = found;
      }
      if (cards.length === 0 && (request.kind === undefined || request.kind === "skill")) {
        const found = await skills(official);
        if (!found) {
          return unavailable;
        }
        cards = found;
      }
      if (cards.length === 0) {
        continue;
      }
      if (!official) {
        const [card] = cards;
        const found =
          cards.length === 1
            ? `there is a community ${card?.kind}`
            : `there are community ${card?.kind}s`;
        notice = `There is no official ${wanted} ${
          appName ? `with “${appName}” in its title` : `for “${query}”`
        }, but ${found}. Review a community package before you install it.`;
      }
      break;
    }
    if (appName && cards.length === 0) {
      const searched = bounded ? ` in the first ${APP_TITLE_SEARCH_LIMIT} results` : "";
      notice = `No plugin with “${appName}” in its title was returned${searched}. Search by capability instead, or name the exact plugin package.`;
    }
  }
  return {
    cards,
    ...(notice ? { notice } : {}),
    text:
      cards.length > 0 || notice
        ? [
            notice,
            ...cards.map(
              (card) => `${card.name}: ${card.installed ? "Installed" : "Available to install"}.`,
            ),
          ]
            .filter(Boolean)
            .join("\n")
        : "plugin" in request
          ? `No ClawHub plugin named “${request.plugin}” was found, so no card is shown. Check the exact package name, or search by capability instead.`
          : "skill" in request
            ? `No ClawHub skill named “${request.skill}” was found, so no card is shown. Check the exact reference, or search by capability instead.`
            : `No ClawHub ${request.kind ?? "plugin or skill"} match was returned for “${request.query}”. Try a more specific capability name.`,
  };
}

export function linkClawHubRecommendations(
  found: ClawHubRecommendationResult,
  config: OpenClawConfig,
): ClawHubRecommendationResult {
  if (found.cards.length === 0) {
    return found;
  }
  const location = resolveControlUiLinkLocation(config);
  const links = found.cards.map((card) => {
    const page = card.kind === "plugin" ? "Plugins" : "Skills";
    const path =
      card.kind === "plugin"
        ? `/plugins/${pluginCatalogRouteSuffix(card.id)}`
        : `/skills/clawhub/${card.skillRef}`;
    const where = location
      ? `${location.origin}${location.basePath}${path}`
      : `open ${page} in the Control UI`;
    return `${card.name}${card.installed ? " (installed)" : ""}: ${where}`;
  });
  return {
    cards: [],
    text: found.text,
    notice: [found.notice, "Install from the Control UI:", ...links].filter(Boolean).join("\n"),
  };
}

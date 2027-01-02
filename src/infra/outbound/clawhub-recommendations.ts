import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { z } from "zod";
import { pluginCatalogRouteSuffix } from "../../../packages/plugin-package-contract/src/catalog-route.js";
import { resolveControlUiLinkLocation } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  joinClawHubPluginCatalog,
  resolvePluginDiscoveryIdentity,
} from "../../plugins/catalog-discovery.js";
import {
  registerClawHubCatalogIconUrls,
  resolveClawHubCatalogIconUrl,
} from "../../plugins/catalog-icon-registry.js";
import { listManagedPlugins } from "../../plugins/management-service.js";
import {
  CLAWHUB_CLI_REGISTRY_CHECK,
  CLAWHUB_RECOMMENDATION_LIMIT,
  CLAWHUB_SKILL_REFERENCE,
  type ClawHubRecommendation,
} from "../../shared/clawhub-recommendations.js";
import { escapeRegExp } from "../../shared/regexp.js";
import { prepareWorkspaceSkillStatus } from "../../skills/discovery/status.js";
import { parseRequestedClawHubSkillRef } from "../../skills/lifecycle/clawhub-store.js";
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
import {
  type ClawHubSkillSearchResult,
  fetchClawHubSkillCatalog,
  fetchClawHubSkillListing,
  fetchClawHubSkillDetail,
  searchClawHubSkills,
} from "../clawhub-skills.js";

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
      "ClawHub cards take either query (with optional kind) to search, or plugin or skill alone to name one exact package. Omit clawhub to send an ordinary message.",
  },
);

const APP_TITLE_SEARCH_LIMIT = 20;
const SKILL_SEARCH_LIMIT = 20;

type ClawHubRecommendationResult = {
  cards: ClawHubRecommendation[];
  text: string;
  notice?: string;
};

type OfferContext = {
  config: OpenClawConfig;
  agentId: string;
  delivery: "cards" | "links";
  workspaceDir?: string;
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
  installedPackages: Map<string, string>,
): ClawHubRecommendation[] {
  registerClawHubCatalogIconUrls(remote.map((entry) => entry.iconUrl));
  const entries = joinClawHubPluginCatalog({ remote, local });
  for (const entry of entries) {
    if (entry.local.installed && entry.catalog.packageName) {
      installedPackages.set(entry.id, entry.catalog.packageName);
    }
  }
  return entries.map((entry) => ({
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

function skillPublisherStatus(official: unknown) {
  return official === true ? "official" : official === false ? "community" : "unknown";
}

function skillReviewNotice(entry: SkillEntry): string | undefined {
  const status = skillPublisherStatus(entry.official);
  if (status === "community") {
    return `${entry.installRef} is a community package. Review it before you install it.`;
  }
  if (status === "unknown") {
    return `ClawHub couldn’t verify whether ${entry.installRef} is official or community. Review the publisher before installing.`;
  }
  return undefined;
}

async function skillCards(
  entries: readonly SkillEntry[],
  params: OfferContext,
): Promise<ClawHubRecommendation[]> {
  if (entries.length === 0) {
    return [];
  }
  const registry = resolveClawHubBaseUrl();
  const local =
    params.delivery === "cards" && params.workspaceDir
      ? (
          await prepareWorkspaceSkillStatus(params.workspaceDir, {
            config: params.config,
            agentId: params.agentId,
          })
        ).report.skills
      : [];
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
    official: skillPublisherStatus(entry.official) === "official",
  }));
  registerClawHubCatalogIconUrls(cards.map((card) => card.iconUrl));
  return cards;
}

function packageReference(
  card: ClawHubRecommendation,
  installedPackages?: ReadonlyMap<string, string>,
) {
  const ref =
    card.kind === "plugin"
      ? (installedPackages?.get(card.id) ?? resolvePluginDiscoveryIdentity(card.id)?.identity)
      : card.skillRef;
  return ref && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(ref) ? ref : undefined;
}

function normalizedAppName(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

export async function resolveClawHubRecommendations(
  params: OfferContext & { request: unknown },
): Promise<ClawHubRecommendationResult> {
  const request = requestSchema.parse(params.request);
  const access = { skipAuth: true };
  const inventory = () =>
    params.delivery === "cards"
      ? listManagedPlugins({ config: params.config })
      : { plugins: [], diagnostics: [], mutationAllowed: false };
  const unavailable = {
    cards: [],
    text: "ClawHub recommendations are unavailable. OpenClaw couldn’t verify any matches or their installation status. Try again.",
  };
  let requiresAccess = false;
  const lookupFailed =
    (page: "Plugins" | "Skills") =>
    (error: unknown): undefined => {
      if (error instanceof ClawHubRequestError && (error.status === 401 || error.status === 403)) {
        requiresAccess = true;
        unavailable.text =
          params.config.gateway?.controlUi?.enabled === false
            ? "ClawHub requires access. Ask the operator to review this request with an authorized ClawHub account."
            : `ClawHub requires access. Sign in to the Control UI and review this request on the ${page} page with an authorized ClawHub account.`;
      }
      return undefined;
    };
  const detailFailed =
    (page: "Plugins" | "Skills") =>
    (error: unknown): "missing" | undefined =>
      error instanceof ClawHubRequestError && error.status === 404
        ? "missing"
        : lookupFailed(page)(error);
  let cards: ClawHubRecommendation[] = [];
  const installedPackages = new Map<string, string>();
  let notice: string | undefined;
  if ("plugin" in request || "skill" in request) {
    if ("plugin" in request) {
      const found = await Promise.all([
        fetchClawHubPluginDetail({ ...access, packageName: request.plugin }),
        inventory(),
      ]).catch(detailFailed("Plugins"));
      if (!found) {
        return unavailable;
      }
      if (found !== "missing") {
        cards = pluginCards([found[0]], found[1], installedPackages);
      }
    } else {
      const requested = parseRequestedClawHubSkillRef(request.skill.toLowerCase());
      const identity = { ...access, slug: requested.slug, ownerHandle: requested.ownerHandle };
      const detail = await fetchClawHubSkillDetail(identity).catch(detailFailed("Skills"));
      if (!detail) {
        return unavailable;
      }
      if (detail !== "missing" && detail.skill) {
        const { slug, displayName, summary, icon } = detail.skill;
        const owner = detail.owner?.handle;
        if (!owner || owner !== requested.ownerHandle || slug !== requested.slug) {
          return unavailable;
        }
        const installRef = `@${owner}/${slug}`;
        const listing =
          typeof detail.skill.isOfficial === "boolean"
            ? { official: detail.skill.isOfficial }
            : await fetchClawHubSkillListing(identity).catch(lookupFailed("Skills"));
        let official = listing?.official;
        if (official == null) {
          const matches = await fetchClawHubSkillCatalog({
            ...access,
            query: slug,
            officialOnly: true,
            limit: 100,
          }).catch(lookupFailed("Skills"));
          official = matches?.items.find(
            (item) => item.installRef === installRef && item.official === true,
          )?.official;
          if (official == null && requiresAccess) {
            return unavailable;
          }
        }
        const entry = { installRef, displayName, summary, icon, official };
        cards = await skillCards([entry], params);
        if (!cards[0]?.installed) {
          notice = skillReviewNotice(entry);
        }
      }
    }
    const [card] = cards;
    if (!card) {
      const kind = "plugin" in request ? "plugin" : "skill";
      const page = kind === "plugin" ? "Plugins" : "Skills";
      const review =
        params.config.gateway?.controlUi?.enabled === false
          ? "Ask the operator to review the exact package with an authorized ClawHub account."
          : `Sign in to the Control UI and look up the exact package on the ${page} page with an authorized ClawHub account.`;
      return { cards: [], text: `No public ClawHub ${kind} matched that exact name. ${review}` };
    }
    if (card.kind === "plugin" && !card.official && !card.installed) {
      notice = `${packageReference(card) ?? "This"} is a community package. Review it before you install it.`;
    }
  } else {
    const query = request.query.replace(/^install\s+/iu, "");
    const app = request.kind === "app";
    const limit = app ? APP_TITLE_SEARCH_LIMIT : CLAWHUB_RECOMMENDATION_LIMIT;
    let appName: string | undefined;
    let bounded = false;
    let officialBounded = false;
    const plugins = async (official: boolean) => {
      const found = await Promise.all([
        fetchClawHubPluginCatalog({
          ...access,
          query,
          intent: official ? "official" : "all",
          limit,
        }),
        inventory(),
      ]).catch(lookupFailed("Plugins"));
      if (!found) {
        return undefined;
      }
      const [catalog, local] = found;
      if (app) {
        appName ??= catalog.connections?.[0]?.app.name ?? query;
        bounded ||= catalog.items.length >= limit;
        if (official) {
          officialBounded = bounded;
        }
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
        installedPackages,
      );
    };
    let publisherUnknown = false;
    let fallbackSkills: ClawHubSkillSearchResult[] = [];
    const skills = async (official: boolean) => {
      if (!official) {
        if (fallbackSkills.some((entry) => skillPublisherStatus(entry.official) === "unknown")) {
          notice = fallbackSkills.map(skillReviewNotice).filter(Boolean).join("\n");
        }
        return skillCards(fallbackSkills, params);
      }
      const options = { ...access, query, limit: SKILL_SEARCH_LIMIT };
      const eligible = (entries: ClawHubSkillSearchResult[]) =>
        entries.filter(
          (entry) => !entry.installOnly && CLAWHUB_SKILL_REFERENCE.test(entry.installRef),
        );
      const officialMatches = (entries: ClawHubSkillSearchResult[]) =>
        entries
          .filter((entry) => skillPublisherStatus(entry.official) === "official")
          .slice(0, CLAWHUB_RECOMMENDATION_LIMIT);
      const catalog = await fetchClawHubSkillCatalog({ ...options, officialOnly: true }).catch(
        lookupFailed("Skills"),
      );
      const catalogSkills = eligible(catalog?.items ?? []);
      const listed = officialMatches(catalogSkills);
      if (listed.length) {
        return skillCards(listed, params);
      }
      const semantic = await searchClawHubSkills(options).catch(lookupFailed("Skills"));
      if (!semantic) {
        return undefined;
      }
      const candidates = eligible(semantic);
      const matches = officialMatches(candidates);
      if (matches.length) {
        return skillCards(matches, params);
      }
      if (!catalog) {
        return undefined;
      }
      publisherUnknown = [...catalogSkills, ...candidates].some(
        (entry) => skillPublisherStatus(entry.official) === "unknown",
      );
      fallbackSkills = candidates.slice(0, CLAWHUB_RECOMMENDATION_LIMIT);
      return [];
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
      if (!official && !notice) {
        const [card] = cards;
        const found =
          cards.length === 1
            ? `there is a community ${card?.kind}`
            : `there are community ${card?.kind}s`;
        const subject = appName ? `with “${appName}” in its title` : `for “${query}”`;
        const absent = officialBounded
          ? `No plugin ${subject} appeared in the first ${APP_TITLE_SEARCH_LIMIT} official results`
          : publisherUnknown
            ? `ClawHub couldn’t verify every publisher ${subject}`
            : `There is no official ${wanted} ${subject}`;
        notice = `${absent}, but ${found}. Review a community package before you install it.`;
      }
      break;
    }
    if (!appName && cards.length === 0) {
      return {
        cards,
        text: `No ClawHub ${request.kind ?? "plugin or skill"} match was returned for “${request.query}”. Try a more specific capability name.`,
      };
    }
    if (appName && cards.length === 0) {
      const searched = bounded ? ` in the first ${APP_TITLE_SEARCH_LIMIT} results` : "";
      notice = `No plugin with “${appName}” in its title was returned${searched}. Search by capability instead, or name the exact plugin package.`;
    }
  }
  if (params.delivery === "links" && cards.length > 0) {
    const text = linkClawHubRecommendations(cards, params, notice);
    return { cards: [], text, notice: text };
  }
  if (cards.length > 0) {
    const installed = cards
      .filter((card) => card.installed)
      .map((card) =>
        card.kind === "skill"
          ? `${card.skillRef} is already installed for ${params.agentId}.`
          : `${packageReference(card, installedPackages) ?? "This plugin"} is already installed.`,
      );
    const available = cards.filter((card) => !card.installed);
    const summary = [notice, ...installed].filter(Boolean).join("\n");
    notice = available.length ? linkClawHubRecommendations(available, params, summary) : summary;
  }
  return {
    cards,
    ...(notice ? { notice } : {}),
    text: [
      notice,
      ...cards.map(
        (card) =>
          `${packageReference(card, installedPackages) ?? card.kind}: ${card.installed ? "Installed" : "Available to install"}.`,
      ),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function linkClawHubRecommendations(
  cards: ClawHubRecommendation[],
  { config, agentId, delivery }: OfferContext,
  notice?: string,
): string {
  const disabled = config.gateway?.controlUi?.enabled === false;
  const location = resolveControlUiLinkLocation(config);
  const links = cards.map((card) => {
    const ref = packageReference(card);
    if (!ref || (disabled && card.kind === "skill" && !/^[a-z0-9][a-z0-9_-]*$/iu.test(agentId))) {
      return `Ask the operator to verify this ${card.kind} before installing it.`;
    }
    if (disabled) {
      return card.kind === "plugin"
        ? `openclaw plugins install clawhub:${ref}`
        : `openclaw skills install ${ref} --agent ${agentId}`;
    }
    const path =
      card.kind === "plugin"
        ? `/plugins/${pluginCatalogRouteSuffix(card.id)}`
        : `/skills/clawhub/${card.skillRef}?${new URLSearchParams({ agent: agentId })}`;
    if (!location) {
      return card.kind === "plugin"
        ? `Open Plugins in the Control UI and find ${ref}.`
        : `Open Skills for ${agentId} in the Control UI and find ${ref}.`;
    }
    return `${ref}: ${location.origin}${location.basePath}${path}`;
  });
  const instruction = disabled
    ? `The Control UI is disabled. ${CLAWHUB_CLI_REGISTRY_CHECK}`
    : delivery === "links" && cards.some((card) => card.kind === "skill")
      ? `Ask a Gateway administrator to add ${cards.length === 1 ? "this skill" : "these skills"} to the ${agentId} workspace, not My skills.`
      : location
        ? "Install from the Control UI:"
        : undefined;
  return [notice, instruction, ...links].filter(Boolean).join("\n");
}

import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { z } from "zod";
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
  CLAWHUB_RECOMMENDATION_LIMIT,
  CLAWHUB_PLUGIN_INSTALLATION_LIMIT,
  type ClawHubRecommendation,
} from "../../shared/clawhub-recommendations.js";
import { escapeRegExp } from "../../shared/regexp.js";
import { prepareWorkspaceSkillStatus } from "../../skills/discovery/status.js";
import {
  isCanonicalClawHubPackageName,
  isExactSemVer,
} from "../../templates/schema-portability.js";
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
    z.object({ plugin: z.string().trim().min(1).max(214) }).strict(),
    z
      .object({
        plugins: z
          .array(
            z
              .object({
                ref: z
                  .string()
                  .trim()
                  .min(1)
                  .max(214)
                  .refine((ref) => ref.startsWith("@") && isCanonicalClawHubPackageName(ref), {
                    error: "Plugin batches require publisher-qualified package refs.",
                  }),
                version: z.string().min(1).max(256).refine(isExactSemVer, {
                  error: "Plugin batches require exact versions.",
                }),
              })
              .strict(),
          )
          .min(1)
          .max(CLAWHUB_PLUGIN_INSTALLATION_LIMIT),
        name: z.string().trim().min(1).max(120).optional(),
      })
      .strict()
      .superRefine((request, ctx) => {
        const versions = new Map<string, string>();
        for (const plugin of request.plugins) {
          const version = versions.get(plugin.ref);
          if (version !== undefined && version !== plugin.version) {
            ctx.addIssue({ code: "custom", message: "Conflicting versions for one plugin ref." });
          }
          versions.set(plugin.ref, plugin.version);
        }
      }),
  ],
  {
    error:
      "ClawHub cards take either query (with optional kind) to search, plugin alone to name one exact plugin package, or plugins (with optional name) for an exact-version batch.",
  },
);

const APP_TITLE_SEARCH_LIMIT = 20;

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
    text: "ClawHub recommendations are unavailable. OpenClaw couldn’t verify any matches or their installation status. Try again.",
  };
  let cards: ClawHubRecommendation[] = [];
  let appReplyText: string | undefined;
  if ("plugins" in request) {
    const installations = [
      ...new Map(
        request.plugins.map(({ ref, version }) => [ref, { packageName: ref, version }]),
      ).values(),
    ];
    const found = await Promise.all([
      Promise.all(installations.map((plugin) => fetchClawHubPluginDetail(plugin))),
      listManagedPlugins({ config: params.config }),
    ]).catch(() => undefined);
    if (!found) {
      return unavailable;
    }
    const [remote, local] = found;
    const resolved = pluginCards(remote, local);
    const first = resolved.find(
      (card) => resolvePluginDiscoveryIdentity(card.id)?.identity === installations[0]?.packageName,
    );
    if (!first || first.kind !== "plugin") {
      return unavailable;
    }
    cards = [
      {
        type: "clawhub",
        kind: "plugin",
        id: first.id,
        name: request.name ?? "Required plugins",
        installed: installations.every((installation) => {
          const card = resolved.find(
            (candidate) =>
              resolvePluginDiscoveryIdentity(candidate.id)?.identity === installation.packageName,
          );
          return (
            card?.kind === "plugin" &&
            card.installed &&
            local.plugins.some(
              (plugin) =>
                plugin.id === card.pluginId &&
                plugin.installed &&
                plugin.version === installation.version,
            )
          );
        }),
        official: resolved.every((card) => card.official),
        installations,
      },
    ];
  } else if ("plugin" in request) {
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
        limit: request.kind === "app" ? APP_TITLE_SEARCH_LIMIT : CLAWHUB_RECOMMENDATION_LIMIT,
      }),
      listManagedPlugins({ config: params.config }),
    ]).catch(() => undefined);
    if (!found) {
      return unavailable;
    }
    const [catalog, local] = found;
    const appName =
      request.kind === "app" ? (catalog.connections?.[0]?.app.name ?? query) : undefined;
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
              (item.displayName !== item.packageName &&
                title.test(normalizedAppName(item.displayName)))),
        )
        .slice(0, CLAWHUB_RECOMMENDATION_LIMIT),
      local,
    );
    if (appName && !cards.length) {
      const searched =
        catalog.items.length >= APP_TITLE_SEARCH_LIMIT
          ? ` in the first ${APP_TITLE_SEARCH_LIMIT} results`
          : "";
      appReplyText = `No official plugin with “${appName}” in its title was returned${searched}. Search by capability instead, or name the exact plugin package.`;
    }
  }
  if (
    !("plugin" in request) &&
    !("plugins" in request) &&
    (request.kind === undefined || request.kind === "skill") &&
    cards.length === 0
  ) {
    const remote = await searchClawHubSkills({ query: request.query, limit: 20 }).catch(
      () => undefined,
    );
    if (!remote) {
      return unavailable;
    }
    const official = remote
      .filter((entry) => entry.official === true && !entry.installOnly)
      .slice(0, CLAWHUB_RECOMMENDATION_LIMIT);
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
    cards = official.map((entry) => ({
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
    registerClawHubCatalogIconUrls(cards.map((card) => card.iconUrl));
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
        : "plugins" in request
          ? "ClawHub plugin recommendations are unavailable."
          : "plugin" in request
            ? `No ClawHub plugin named “${request.plugin}” was found, so no card is shown. Check the exact package name, or search by capability instead.`
            : `No official ClawHub ${request.kind ?? "plugin or skill"} match was returned for “${request.query}”. Try a more specific capability name.`,
  };
}

import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  ErrorCodes,
  errorShape,
  validatePluginsInspectParams,
  validatePluginsSkillsReadParams,
  validatePluginsCatalogBrowseParams,
  validatePluginsCatalogCategoriesParams,
  validatePluginsCatalogGetParams,
  validatePluginsListParams,
  validatePluginsRecipesParams,
  validatePluginsSearchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { parsePluginCapabilities } from "../../../packages/plugin-package-contract/src/capabilities.js";
import { resolveIsConfigReadOnly } from "../../config/paths.js";
import { resolveClawHubBaseUrl } from "../../infra/clawhub-client.js";
import {
  fetchClawHubPluginCatalog,
  fetchClawHubPluginCategories,
  fetchClawHubPluginDetail,
  fetchClawHubPluginOverview,
} from "../../infra/clawhub-plugin-catalog.js";
import { fetchClawHubPluginSkill } from "../../infra/clawhub-plugin-skills.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  findLocalPluginByIdentity,
  joinClawHubPluginCatalog,
  joinClawHubPluginDetail,
  joinLocalPluginDetail,
  pluginCatalogId,
  resolvePluginDiscoveryIdentity,
} from "../../plugins/catalog-discovery.js";
import { registerClawHubCatalogIconUrls } from "../../plugins/catalog-icon-registry.js";
import { searchInstallablePluginPackages } from "../../plugins/catalog-search.js";
import { ManagedPluginLifecycleError } from "../../plugins/management-lifecycle-error.js";
import {
  inspectManagedPlugin,
  listManagedPlugins,
  resolveManagedPluginMetadata,
} from "../../plugins/management-service.js";
import { readManagedPluginSkill } from "../../plugins/management-skill-read.js";
import { getPluginInstance } from "../../plugins/plugin-instance-scope.js";
import { listPluginRecipes } from "../../plugins/plugin-recipes.js";
import { getPluginRegistryGatewayOwner } from "../../plugins/registry-lifecycle.js";
import { resolvePluginRuntimeVersion } from "../../plugins/reported-version.js";
import {
  getPluginRegistryVersion,
  getRetiringPluginRegistries,
} from "../../plugins/runtime-state.js";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import { buildPluginSdkDeprecationNotices } from "../../plugins/sdk-deprecation-notices.js";
import { listPluginServiceHealthFailures } from "../../plugins/service-health.js";
import { validatePluginSkillPath } from "../../skills/loading/plugin-skill-bundle.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { catalogHandlers } from "./catalog.js";
import { pluginForClient } from "./plugin-release-fields.js";
import { readArchivedApp } from "./plugins-archived-app.js";
import { pluginCredentialHandlers } from "./plugins.credentials.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

function pluginReadError(error: unknown) {
  return errorShape(
    error instanceof ManagedPluginLifecycleError && error.kind === "invalid-request"
      ? ErrorCodes.INVALID_REQUEST
      : ErrorCodes.UNAVAILABLE,
    formatErrorMessage(error),
  );
}

function pluginCatalogError(subject: "discovery is" | "categories are" | "details are") {
  return (error: unknown) =>
    errorShape(
      ErrorCodes.UNAVAILABLE,
      `Plugin ${subject} unavailable: ${formatErrorMessage(error)}. Retry to reconnect to ClawHub.`,
    );
}

export const pluginsHandlers: GatewayRequestHandlers = {
  ...catalogHandlers,
  ...pluginCredentialHandlers,
  "plugins.skills.read": defineValidatedGatewayHandler(
    "plugins.skills.read",
    validatePluginsSkillsReadParams,
    async ({ params, respond, context }) => {
      if (params.path !== undefined) {
        try {
          validatePluginSkillPath(params.path);
        } catch {
          throw new ManagedPluginLifecycleError("Invalid plugin skill bundle path.");
        }
      }
      if (params.source === "installed") {
        respond(
          true,
          await readManagedPluginSkill({
            config: context.getRuntimeConfig(),
            pluginId: params.pluginId,
            skillName: params.skillName,
            path: params.path,
            version: params.version,
          }),
          undefined,
        );
        return;
      }
      const identity = resolvePluginDiscoveryIdentity(params.catalogId);
      if (!identity || identity.origin !== "clawhub") {
        throw new ManagedPluginLifecycleError("Unknown ClawHub plugin identity.");
      }
      respond(
        true,
        await fetchClawHubPluginSkill({
          packageName: identity.identity,
          version: params.version,
          skillName: params.skillName,
          path: params.path,
        }),
        undefined,
      );
    },
    pluginReadError,
  ),
  "plugins.list": defineValidatedGatewayHandler(
    "plugins.list",
    validatePluginsListParams,
    async ({ params, respond, context, client }) => {
      const catalog = await listManagedPlugins({
        config: context.getRuntimeConfig(),
        cachedCatalogOnly: true,
        ...(params.runtimeVersion === true && !params.projection ? { runtimeVersion: true } : {}),
      });
      if (params.projection === "names") {
        respond(true, { plugins: catalog.plugins.map(({ name }) => ({ name })) }, undefined);
        return;
      }
      const registry = getPluginRegistryForContext();
      const records = new Map(registry?.plugins.toReversed().map((record) => [record.id, record]));
      const failures = new Map(
        registry
          ? listPluginServiceHealthFailures(registry).map((failure) => [failure.pluginId, failure])
          : [],
      );
      respond(
        true,
        {
          ...catalog,
          generation: getPluginRegistryVersion(registry),
          plugins: catalog.plugins.map((plugin) => {
            const record = records.get(plugin.id);
            const runtimeVersion =
              params.runtimeVersion === true && record?.status === "loaded"
                ? (getPluginInstance(record)?.owner?.loadedPackageVersion ??
                  resolvePluginRuntimeVersion(record))
                : undefined;
            const failure = failures.get(plugin.id);
            const error = failure ? `${failure.serviceId}: ${failure.error}` : record?.error;
            return Object.assign({}, pluginForClient(plugin, client?.connect.caps), {
              compatibilityNotices: buildPluginSdkDeprecationNotices(plugin.id),
              catalogId: pluginCatalogId(plugin),
              runtime: {
                state:
                  record?.status === "loaded"
                    ? failure
                      ? "service-failed"
                      : "active"
                    : record?.status === "disabled"
                      ? "disabled"
                      : "unloaded",
                ...(runtimeVersion ? { version: runtimeVersion } : {}),
                ...(error ? { error: truncateUtf16Safe(error, 2000) } : {}),
              },
            });
          }),
        },
        undefined,
      );
    },
    (error) => errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)),
  ),
  "plugins.recipes": defineValidatedGatewayHandler(
    "plugins.recipes",
    validatePluginsRecipesParams,
    ({ params, respond, context }) => {
      respond(
        true,
        { recipes: listPluginRecipes({ config: context.getRuntimeConfig(), kind: params.kind }) },
        undefined,
      );
    },
    (error) => errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)),
  ),
  "plugins.inspect": defineValidatedGatewayHandler(
    "plugins.inspect",
    validatePluginsInspectParams,
    async ({ params, respond, context, client, signal, hasCurrentClientAuthority }) => {
      let target: { pluginId: string } | { clawhub: { packageName: string; version?: string } };
      if ("pluginId" in params) {
        target = { pluginId: params.pluginId };
      } else if ("source" in params) {
        target = { clawhub: { packageName: params.packageName, version: params.version } };
      } else {
        const identity = resolvePluginDiscoveryIdentity(params.catalogId);
        if (!identity) {
          throw new ManagedPluginLifecycleError("Unknown plugin catalog identity.", {
            kind: "invalid-request",
          });
        }
        if (identity.origin === "local" && params.version) {
          throw new ManagedPluginLifecycleError(
            "Local plugin inspection does not select releases.",
            {
              kind: "invalid-request",
            },
          );
        }
        target =
          identity.origin === "clawhub"
            ? { clawhub: { packageName: identity.identity, version: params.version } }
            : { pluginId: identity.identity };
      }
      const remote = "clawhub" in target;
      const inspected = await inspectManagedPlugin({
        config: context.getRuntimeConfig(),
        ...target,
      });
      const canInspectRetentions =
        !remote &&
        client &&
        !client.invalidated &&
        !client.connectionSignal?.aborted &&
        !signal?.aborted &&
        client.connect.scopes?.includes("operator.admin") &&
        (!hasCurrentClientAuthority || hasCurrentClientAuthority());
      const registry = canInspectRetentions ? getPluginRegistryForContext() : undefined;
      const record = registry?.plugins.find((entry) => entry.id === inspected.plugin.id);
      const instance = record && getPluginInstance(record);
      const gatewayOwner = registry && getPluginRegistryGatewayOwner(registry);
      const predecessors = gatewayOwner
        ? getRetiringPluginRegistries().flatMap((previous) => {
            if (getPluginRegistryGatewayOwner(previous) !== gatewayOwner) {
              return [];
            }
            const previousRecord = previous.plugins.find(
              (entry) => entry.id === inspected.plugin.id,
            );
            const predecessor = previousRecord && getPluginInstance(previousRecord);
            return predecessor &&
              predecessor !== instance &&
              predecessor.owner?.registry === previous
              ? [
                  {
                    generation: getPluginRegistryVersion(previous),
                    ...predecessor.retentionSnapshot(),
                  },
                ]
              : [];
          })
        : [];
      const runtimeRetention = instance?.retentionSnapshot();
      const decisionConfig = remote ? undefined : context.getRuntimeConfig();
      respond(
        true,
        {
          ...inspected,
          plugin: pluginForClient(inspected.plugin, client?.connect.caps),
          ...(canInspectRetentions
            ? {
                runtimeRetention: predecessors.length
                  ? { ...runtimeRetention, predecessors }
                  : (runtimeRetention ?? null),
              }
            : {}),
          decisions: decisionConfig
            ? (getPluginRegistryForContext()
                ?.decisionProviders.filter((entry) => entry.pluginId === inspected.plugin.id)
                .map((entry) => entry.host.inspect(decisionConfig)) ?? [])
            : [],
        },
        undefined,
      );
    },
    pluginReadError,
  ),
  "plugins.search": defineValidatedGatewayHandler(
    "plugins.search",
    validatePluginsSearchParams,
    async ({ params, respond }) => {
      const results = await searchInstallablePluginPackages({
        query: params.query,
        limit: params.limit,
      });
      respond(
        true,
        {
          results: results.flatMap((entry) => {
            if (
              entry.package.family !== "code-plugin" &&
              entry.package.family !== "bundle-plugin"
            ) {
              return [];
            }
            const downloads = entry.package.stats?.downloads;
            return [
              {
                score: entry.score,
                package: {
                  name: entry.package.name,
                  displayName: entry.package.displayName,
                  family: entry.package.family,
                  channel: entry.package.channel,
                  isOfficial: entry.package.isOfficial,
                  ...(entry.package.summary ? { summary: entry.package.summary } : {}),
                  ...(entry.package.latestVersion
                    ? { latestVersion: entry.package.latestVersion }
                    : {}),
                  ...(entry.package.runtimeId ? { runtimeId: entry.package.runtimeId } : {}),
                  ...(typeof downloads === "number" && Number.isFinite(downloads) && downloads >= 0
                    ? { downloads }
                    : {}),
                  ...(entry.package.verificationTier
                    ? { verificationTier: entry.package.verificationTier }
                    : {}),
                },
              },
            ];
          }),
        },
        undefined,
      );
    },
    (error) => errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)),
  ),
  "plugins.catalog.browse": defineValidatedGatewayHandler(
    "plugins.catalog.browse",
    validatePluginsCatalogBrowseParams,
    async ({ params, respond, context, client, signal }) => {
      if (params.archivedApp) {
        const archivedApp = await readArchivedApp(
          context.getRuntimeConfig(),
          params.archivedApp,
          hasGatewayAdminScope(client) && !resolveIsConfigReadOnly(),
          signal,
        ).catch(() => undefined);
        respond(true, { items: [], ...(archivedApp ? { archivedApp } : {}) }, undefined);
        return;
      }
      if (params.query?.trim() && params.cursor) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Plugin search does not accept a browse cursor.",
        );
        return;
      }
      const query = params.query?.trim();
      const intent = params.intent ?? "all";
      const includeBundledOnly = intent === "bundled" || intent === "official" || intent === "all";
      const capabilities = parsePluginCapabilities(params.capabilities);
      const config = context.getRuntimeConfig();
      const metadata = capabilities.length
        ? resolveManagedPluginMetadata(config, process.env)
        : undefined;
      const overviewRequest =
        intent === "all" && !query && !params.category && !params.cursor && !capabilities.length;
      const remoteRequest: ReturnType<typeof fetchClawHubPluginCatalog> = overviewRequest
        ? fetchClawHubPluginOverview()
        : intent === "bundled"
          ? Promise.resolve({ items: [] })
          : fetchClawHubPluginCatalog({
              query,
              ...(params.searchSource ? { searchSource: params.searchSource } : {}),
              intent,
              category: params.category,
              capabilities: capabilities.join(",") || undefined,
              ...(signal ? { signal } : {}),
              cursor: params.cursor,
              limit: params.pageSize ?? 20,
            });
      const [[remoteResult], local] = await Promise.all([
        Promise.allSettled([remoteRequest]),
        listManagedPlugins({ config, ...(metadata ? { metadata } : {}), cachedCatalogOnly: true }),
      ]);
      const catalogOptions = {
        local,
        includeBundledOnly,
        capabilityFilter: metadata
          ? { slugs: capabilities, manifests: metadata.byPluginId }
          : undefined,
        intent,
        category: params.category,
        query: params.query,
        cursor: params.cursor,
      };
      const unavailableMessage = (message: string) =>
        `ClawHub is unavailable: ${message}.${
          intent === "all"
            ? " Installed plugins remain available."
            : includeBundledOnly
              ? " Bundled plugins remain available."
              : ""
        }`;
      try {
        if (remoteResult.status === "rejected") {
          throw remoteResult.reason;
        }
        const remote = remoteResult.value;
        const items = joinClawHubPluginCatalog({
          ...catalogOptions,
          remote: remote.items,
          categories: remote.categories,
        });
        registerClawHubCatalogIconUrls(items.map((item) => item.catalog.imageUrl));
        respond(
          true,
          {
            items,
            ...(overviewRequest ? { categories: remote.categories } : {}),
            ...(remote.nextCursor ? { nextCursor: remote.nextCursor } : {}),
            ...(remote.manualContinuation ? { manualContinuation: true } : {}),
            ...(remote.remoteError ? { remoteError: unavailableMessage(remote.remoteError) } : {}),
            ...(remote.retryAfterMs !== undefined ? { retryAfterMs: remote.retryAfterMs } : {}),
            ...(remote.capabilityFilterIncomplete
              ? { capabilityFilterIncomplete: remote.capabilityFilterIncomplete }
              : {}),
          },
          undefined,
        );
      } catch (error) {
        respond(
          true,
          {
            items: joinClawHubPluginCatalog({ ...catalogOptions, remote: [] }),
            ...(params.cursor ? { nextCursor: params.cursor } : {}),
            remoteError: unavailableMessage(formatErrorMessage(error)),
          },
          undefined,
        );
      }
    },
    pluginCatalogError("discovery is"),
  ),
  "plugins.catalog.categories": defineValidatedGatewayHandler(
    "plugins.catalog.categories",
    validatePluginsCatalogCategoriesParams,
    async ({ respond }) => {
      respond(true, { categories: await fetchClawHubPluginCategories() }, undefined);
    },
    pluginCatalogError("categories are"),
  ),
  "plugins.catalog.get": defineValidatedGatewayHandler(
    "plugins.catalog.get",
    validatePluginsCatalogGetParams,
    async ({ params, respond, context }) => {
      const identity = resolvePluginDiscoveryIdentity(params.id);
      if (!identity) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "Unknown plugin discovery identity.");
        return;
      }
      if (identity.origin === "local" && params.version) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Local plugin details do not select releases.",
        );
        return;
      }
      const config = context.getRuntimeConfig();
      const remoteRequest =
        identity.origin === "local"
          ? []
          : [
              fetchClawHubPluginDetail({
                packageName: identity.identity,
                ...(params.version ? { version: params.version } : {}),
              }),
            ];
      const [[remoteResult], local] = await Promise.all([
        Promise.allSettled(remoteRequest),
        listManagedPlugins({ config, cachedCatalogOnly: true, prepareReleaseFor: identity }),
      ]);
      const localPlugin = findLocalPluginByIdentity(local, identity.identity, identity.origin);
      let remoteError: string | undefined;
      if (remoteResult) {
        try {
          if (remoteResult.status === "rejected") {
            throw remoteResult.reason;
          }
          const remote = remoteResult.value;
          registerClawHubCatalogIconUrls([remote.iconUrl, remote.owner?.imageUrl]);
          respond(true, joinClawHubPluginDetail({ remote, local }), undefined);
          return;
        } catch (error) {
          if (!localPlugin) {
            throw error;
          }
          remoteError = `ClawHub details are unavailable: ${formatErrorMessage(error)}. Showing installed plugin metadata.`;
        }
      } else if (!localPlugin) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Unknown local plugin discovery identity.",
        );
        return;
      }
      const inspectionPluginId = localPlugin.installed
        ? localPlugin.id
        : identity.origin === "local" && localPlugin.install?.source === "official"
          ? localPlugin.install.pluginId
          : undefined;
      const inspection = inspectionPluginId
        ? await inspectManagedPlugin({
            config: context.getRuntimeConfig(),
            pluginId: inspectionPluginId,
          })
        : undefined;
      const result = joinLocalPluginDetail({ plugin: localPlugin, local, inspection });
      if (remoteError) {
        result.plugin.id = params.id;
        result.plugin.catalog.packageName = identity.identity;
        result.detail = {
          ...result.detail,
          packageName: identity.identity,
          registry: resolveClawHubBaseUrl(),
          remoteError,
          ...(params.version ? { requestedVersion: params.version } : {}),
          selectedRelease: null,
          downloadability: {
            status: "unknown",
            reason: "ClawHub release metadata is unavailable.",
          },
        };
      }
      respond(true, result, undefined);
    },
    pluginCatalogError("details are"),
  ),
};

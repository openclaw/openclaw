import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  ErrorCodes,
  type SessionCatalog,
  validateSessionsCatalogListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { prepareShellPathFromLoginShell } from "../../infra/shell-env.js";
import { getGatewayRestartDrainSignal } from "../../process/gateway-work-admission.js";
import { resolveSessionCatalogProfileRelation } from "../session-catalog-identity.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import { respondError } from "./response.js";
import {
  createSessionCatalogRequestEntrySnapshot,
  selectSessionCatalogEntryKeys,
  type SessionCatalogInstances,
} from "./session-catalog-entry-snapshot.js";
import { startSessionCatalogRequestDiagnostics } from "./session-catalog-list-diagnostics.js";
import {
  SessionCatalogListLifetime,
  type CatalogListProgressSubscriber,
} from "./session-catalog-list-lifetime.js";
import {
  getSessionCatalogListOperations,
  listSessionCatalogWithinBudget,
  retainSessionCatalogHostStatus,
  resolvePublishedSessionCatalogs,
  sessionCatalogListKey,
  type CatalogListEnumeration,
} from "./session-catalog-list-operations.js";
import {
  allowProcessHomeFallback,
  catalogRegistrationSnapshot,
  createSessionCatalogRequestNodeSnapshot,
  listSessionCatalogProvider,
  resolveProviderCreateTarget,
} from "./session-catalog-provider-access.js";
import { catalogError, catalogResult } from "./session-catalog-result.js";
import {
  filterSessionCatalogHost,
  resolveSessionCatalogVisibility,
} from "./session-catalog-visibility.js";
import { defineValidatedGatewayHandler } from "./validation.js";

const SESSION_CATALOG_SEARCH_MAX_UTF16_UNITS = 500;

type CatalogListResult = { catalogs: SessionCatalog[] };

export const listSessionCatalogHandler = defineValidatedGatewayHandler(
  "sessions.catalog.list",
  validateSessionsCatalogListParams,
  async ({ params, respond, context, client, signal }) => {
    const request = params;
    if (request.cursors !== undefined && request.catalogId === undefined) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "catalogId is required when cursors are provided",
      );
      return;
    }
    const catalogRegistrations = catalogRegistrationSnapshot();
    const requestedProvider = request.catalogId
      ? catalogRegistrations.providers.find((candidate) => candidate.id === request.catalogId)
      : undefined;
    if (request.catalogId && !requestedProvider) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `unknown session catalog: ${request.catalogId}`,
      );
      return;
    }
    const selected = requestedProvider ? [requestedProvider] : catalogRegistrations.providers;
    if (request.metadataOnly || selected.length === 0) {
      const metadataConfig = context.getRuntimeConfig();
      const metadataAgent = resolveAgentIdOrRespondError({
        rawAgentId: request.agentId,
        respond,
        cfg: metadataConfig,
      });
      if (!metadataAgent) {
        return;
      }
      respond(true, {
        catalogs: selected.map((provider) => {
          const createTarget = resolveProviderCreateTarget(
            provider,
            metadataAgent.agentId,
            metadataConfig,
          );
          return catalogResult(
            provider,
            catalogRegistrations.shareRoutes.get(provider),
            [],
            undefined,
            createTarget.ok ? createTarget.target : undefined,
          );
        }),
      });
      return;
    }
    const providerAudiences = new Map(selected.map((provider) => [provider.id, provider.audience]));
    const needsPlanningEntries = selected.some(
      (provider) => provider.audience !== "session-viewers",
    );
    const planningReadiness = {
      metadataOnly: true,
      keys: needsPlanningEntries ? undefined : new Map<string, Set<string>>(),
    };
    const projection = requireSessionRowProjection(context);
    const diagnostics = startSessionCatalogRequestDiagnostics();
    const searchInput = normalizeOptionalString(request.search);
    const search = searchInput
      ? truncateUtf16Safe(searchInput, SESSION_CATALOG_SEARCH_MAX_UTF16_UNITS)
      : undefined;
    let profileRelation: Awaited<ReturnType<typeof resolveSessionCatalogProfileRelation>>;
    let relationError: Error | undefined;
    if (request.profileRelation && selected.some((provider) => provider.supportsProfileRelation)) {
      try {
        profileRelation = await resolveSessionCatalogProfileRelation(
          request.profileRelation,
          client?.authenticatedUserProfile?.profileId,
        );
      } catch (error) {
        // Local catalogs keep their existing client-side filter; only shared queries need this identity.
        relationError =
          error instanceof Error ? error : new Error("Profile selection failed", { cause: error });
      }
    }
    let finishInitialProjection: (() => void) | undefined;
    try {
      while (projection.needsSelectionPreparation(planningReadiness)) {
        finishInitialProjection ??= diagnostics?.startWait("projection_initial");
        await projection.prepareSelection(planningReadiness);
      }
    } finally {
      finishInitialProjection?.();
    }
    const config = context.getRuntimeConfig();
    const resolvedAgent = resolveAgentIdOrRespondError({
      rawAgentId: request.agentId,
      respond,
      cfg: config,
    });
    if (!resolvedAgent) {
      return;
    }
    const allowHomeFallback = allowProcessHomeFallback(context.logGateway);
    // Shared provider enumeration is not permission. Each synchronous delivery gets current
    // caller facts and one canonical index, never the provider's pre-await planning snapshot.
    const deliveryEntries = (catalogs: SessionCatalog[]) => {
      const cfg = context.getRuntimeConfig();
      const selection = selectSessionCatalogEntryKeys(
        cfg,
        resolvedAgent.agentId,
        catalogs.flatMap((catalog) =>
          providerAudiences.get(catalog.id) === "session-viewers"
            ? []
            : catalog.hosts.flatMap((host) =>
                host.sessions.flatMap(({ sessionKey }) => (sessionKey ? [sessionKey] : [])),
              ),
        ),
      );
      return { cfg, selection };
    };
    const prepareDelivery = ({ selection }: ReturnType<typeof deliveryEntries>) => {
      const readiness = { metadataOnly: true, keys: selection };
      return projection.needsSelectionPreparation(readiness)
        ? projection.prepareSelection(readiness)
        : undefined;
    };
    const projectResult = (
      catalogs: SessionCatalog[],
      instancesByCatalog: CatalogListEnumeration["instancesByCatalog"],
      { cfg, selection } = deliveryEntries(catalogs),
    ): CatalogListResult => {
      const visibility = resolveSessionCatalogVisibility(client, cfg);
      const requestEntries = createSessionCatalogRequestEntrySnapshot({
        cfg,
        fallbackAgentId: resolvedAgent.agentId,
        projection,
        selection,
      });
      return {
        catalogs: catalogs.map((catalog) =>
          Object.assign({}, catalog, {
            hosts: catalog.hosts.map((host) =>
              filterSessionCatalogHost(
                requestEntries.projectHostSessions(
                  {
                    ...host,
                    ...(host.profileRelation ? { profileRelation: request.profileRelation } : {}),
                    ...(relationError &&
                    catalog.capabilities.profileRelation &&
                    (!host.error || host.error.code === "FILTER_PARTIAL")
                      ? {
                          error: {
                            code: "FILTER_PARTIAL",
                            message:
                              "Relationship filtering requires a verified GitHub link. Showing authorized rows with client-side matching.",
                          },
                        }
                      : {}),
                  },
                  instancesByCatalog.get(catalog.id)!,
                  providerAudiences.get(catalog.id),
                ),
                visibility,
                {
                  audience: providerAudiences.get(catalog.id),
                  requestEntries,
                },
              ),
            ),
          }),
        ),
      };
    };

    const progressId = request.progressId;
    const progressConnId = progressId && client?.connId ? client.connId : undefined;
    const isProgressCurrent = () =>
      progressConnId !== undefined &&
      client?.invalidated !== true &&
      context.isConnectionActive?.(progressConnId) !== false &&
      (!client?.internal?.agentRuntimeIdentity ||
        context.validateAgentRuntimeApprovalAuthority?.(client.internal.agentRuntimeIdentity) ===
          true);
    const subscriber: CatalogListProgressSubscriber | undefined =
      progressConnId && progressId
        ? (catalog, instances) =>
            context.broadcastToConnIds(
              "sessions.catalog.host",
              {
                progressId,
                agentId: resolvedAgent.agentId,
                catalog: projectResult([catalog], new Map([[catalog.id, instances]])).catalogs[0],
              },
              new Set([progressConnId]),
              { dropIfSlow: true },
            )
        : undefined;
    const allowPartialResults = Boolean(
      request.allowPartialResults === true &&
      subscriber &&
      isProgressCurrent() &&
      !client?.connectionSignal?.aborted &&
      !signal?.aborted &&
      request.hostIds === undefined &&
      request.cursors === undefined,
    );
    const subscribe = (progress: SessionCatalogListLifetime) => {
      if (subscriber && progressConnId) {
        progress.subscribe(
          `${progressConnId}\0${progressId}`,
          subscriber,
          isProgressCurrent,
          client?.connectionSignal ?? signal,
          (catalog) => prepareDelivery(deliveryEntries([catalog])),
        );
      }
    };
    const listKey = sessionCatalogListKey({
      agentId: resolvedAgent.agentId,
      client,
      request: { ...request, profileRelation: profileRelation ?? request.profileRelation },
      allowPartialResults,
      search,
      allowProcessHomeFallback: allowHomeFallback,
      visibilityKey: resolveSessionCatalogVisibility(client, config).cacheKey,
    });
    const operations = getSessionCatalogListOperations(
      config,
      catalogRegistrations,
      context.requestEntryLifetime?.signal,
      client,
    );
    const pending = operations.pending.get(listKey);
    // An in-flight list may finish with its original registry after a hot reload.
    // Delivery still applies current caller visibility; the next request refreshes registrations.
    const progress =
      pending?.progress ??
      new SessionCatalogListLifetime(
        [
          getGatewayRestartDrainSignal(),
          context.requestEntryLifetime?.signal,
          operations.retirement.signal,
          signal,
        ].filter((candidate): candidate is AbortSignal => candidate !== undefined),
      );
    subscribe(progress);
    const enumerate = async () => {
      let requestEntries: ReturnType<typeof createSessionCatalogRequestEntrySnapshot> | undefined;
      const finishPlanning = diagnostics?.startSync("planning");
      try {
        requestEntries = needsPlanningEntries
          ? createSessionCatalogRequestEntrySnapshot({
              cfg: config,
              fallbackAgentId: resolvedAgent.agentId,
              projection,
            })
          : undefined;
        requestEntries?.freeze();
      } finally {
        finishPlanning?.();
      }
      const instancesByCatalog = new Map<string, SessionCatalogInstances>();
      // Partial lists can publish a newer host while another provider or projection still waits.
      const publishedHosts: CatalogListEnumeration["publishedHosts"] = allowPartialResults
        ? new Map()
        : undefined;
      const listNodes = createSessionCatalogRequestNodeSnapshot();
      const finishProvider = diagnostics?.startWait("provider");
      let catalogList: SessionCatalog[];
      try {
        // Plugin availability callbacks retain synchronous executable resolution contracts.
        await prepareShellPathFromLoginShell({ env: process.env });
        progress.assertCurrent();
        catalogList = await Promise.all(
          selected.map(async (provider): Promise<SessionCatalog> => {
            const shareRoute = catalogRegistrations.shareRoutes.get(provider);
            const resolution = resolveProviderCreateTarget(provider, resolvedAgent.agentId, config);
            const createTarget = resolution.ok ? resolution.target : undefined;
            const providerKey = JSON.stringify([listKey, provider.id]);
            const page = await listSessionCatalogWithinBudget(
              operations,
              providerKey,
              progress,
              subscribe,
              catalogResult(provider, shareRoute, [], undefined, createTarget),
              async () => {
                const cached = operations.pages.get(providerKey)?.page;
                const cachedCatalog = cached && resolvePublishedSessionCatalogs(cached)[0];
                const providerInstances: SessionCatalogInstances = new Map();
                const onHost = (host: SessionCatalog["hosts"][number]) => {
                  if (publishedHosts) {
                    const hosts = publishedHosts.get(provider.id) ?? new Map();
                    hosts.set(host.hostId, host);
                    publishedHosts.set(provider.id, hosts);
                  }
                  const previousHost = cachedCatalog?.hosts.find(
                    (candidate) => candidate.hostId === host.hostId,
                  );
                  const currentHost = retainSessionCatalogHostStatus(host, previousHost);
                  requestEntries?.captureHostInstances(host, providerInstances);
                  const catalog = catalogResult(
                    provider,
                    shareRoute,
                    [currentHost],
                    operations.pages.get(providerKey)?.error,
                    createTarget,
                  );
                  // The final response also reconciles these snapshots if a slow client drops a frame.
                  progress.publish(catalog, providerInstances);
                };
                let catalog: SessionCatalog;
                try {
                  const hosts = await progress.runProvider(onHost, (lifetime) => {
                    const providerParams = {
                      agentId: resolvedAgent.agentId,
                      allowPartialResults,
                      allowProcessHomeFallback: allowHomeFallback,
                      search,
                      ...(provider.supportsProfileRelation && profileRelation
                        ? { profileRelation }
                        : {}),
                      limitPerHost: request.limitPerHost,
                      hostIds: request.hostIds,
                      ...(request.cursors !== undefined ? { cursors: request.cursors } : {}),
                      sessionEntries: requestEntries?.sessionEntries,
                      listNodes,
                      ...lifetime,
                    };
                    return listSessionCatalogProvider(
                      provider,
                      providerParams,
                      progress.assertCurrent,
                    );
                  });
                  for (const host of hosts) {
                    requestEntries?.captureHostInstances(host, providerInstances);
                  }
                  catalog = catalogResult(provider, shareRoute, hosts, undefined, createTarget);
                } catch (error) {
                  catalog = catalogResult(
                    provider,
                    shareRoute,
                    [],
                    catalogError(error),
                    createTarget,
                  );
                }
                return {
                  catalogs: [catalog],
                  instancesByCatalog: new Map([[provider.id, providerInstances]]),
                  ...(catalog.error ? {} : { publishedHosts }),
                };
              },
            );
            instancesByCatalog.set(provider.id, page.instancesByCatalog.get(provider.id)!);
            return resolvePublishedSessionCatalogs(page)[0]!;
          }),
        );
      } finally {
        finishProvider?.();
      }
      return { catalogs: catalogList, instancesByCatalog, publishedHosts };
    };
    const operation = pending?.result ?? enumerate();
    const entry = pending ?? { progress, result: operation };
    // Coalesce only concurrent requests; each subsequent list sees current provider rows.
    if (!pending) {
      operations.pending.set(listKey, entry);
    }
    const finishCoalesced = pending ? diagnostics?.startWait("coalesced") : undefined;
    try {
      let result: CatalogListEnumeration;
      try {
        result = await operation;
      } finally {
        finishCoalesced?.();
      }
      let catalogs = resolvePublishedSessionCatalogs(result);
      let entries = deliveryEntries(catalogs);
      let finishFinalProjection: (() => void) | undefined;
      try {
        for (
          let preparation = prepareDelivery(entries);
          preparation;
          preparation = prepareDelivery(entries)
        ) {
          finishFinalProjection ??= diagnostics?.startWait("projection_final");
          await preparation;
          catalogs = resolvePublishedSessionCatalogs(result);
          entries = deliveryEntries(catalogs);
        }
      } finally {
        finishFinalProjection?.();
      }
      const finish = diagnostics?.startSync("delivery");
      try {
        respond(true, projectResult(catalogs, result.instancesByCatalog, entries));
      } finally {
        finish?.();
      }
    } catch (error) {
      if (!pending) {
        progress.retire(error);
      }
      throw error;
    } finally {
      if (!pending) {
        if (operations.pending.get(listKey) === entry) {
          operations.pending.delete(listKey);
        }
        progress.finishListing();
      }
    }
  },
);

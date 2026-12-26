import { withAgentRosterFactsBatch } from "../agents/agent-scope-config.js";
import { captureOAuthRefreshConfigured } from "../agents/auth-health.js";
import { resolvePublishedModelCatalogOwner } from "../agents/prepared-model-catalog-owner.js";
import type { LoadPreparedModelCatalogParams } from "../agents/prepared-model-catalog.js";
import type {
  PublishedModelCatalogOwnerCandidate,
  ResolvedPublishedModelCatalogOwner,
} from "../agents/prepared-model-catalog.types.js";
import {
  copyPreparedModelFullCatalogAuth,
  getPreparedModelRuntimeAuthMaterializations,
  loadPreparedModelRuntimeAuth,
  type PreparedModelRuntimeAuthScope,
} from "../agents/prepared-model-runtime-auth.js";
import { isPreparedModelCatalogFull } from "../agents/prepared-model-runtime.full-catalog.js";
import { getRuntimeConfig } from "../config/io.js";
import { findProviderRuntimeRegistrationInRegistry } from "../plugins/provider-registry-selection.js";
import type { PreparedGatewayModelCatalogSnapshot } from "./server-model-catalog-auth.js";
import { createPreparedGatewayModelCatalog } from "./server-model-catalog-view.js";
import type {
  GatewayModelCatalogLoadParams,
  GatewayModelCatalogSnapshot,
  PreparedGatewayModelCatalog,
  PreparedGatewayModelCatalogReadResult,
} from "./server-model-catalog.types.js";

export type GatewayModelChoice = import("../agents/model-catalog.types.js").ModelCatalogEntry;
export type { GatewayModelCatalogSnapshot } from "./server-model-catalog.types.js";

type GatewayModelCatalogConfig = ReturnType<typeof getRuntimeConfig>;
type LoadPublishedPreparedModelCatalogOwnerSnapshot = (params: {
  agentId?: string;
  agentDir?: string;
  config: GatewayModelCatalogConfig;
  readOnly?: boolean;
  refreshFullCatalog?: LoadPreparedModelCatalogParams["refreshFullCatalog"];
  providerDiscoveryProviderIds?: readonly string[];
  workspaceDir?: string;
}) => Promise<PublishedModelCatalogOwnerCandidate>;
type LoadGatewayModelCatalogParams = GatewayModelCatalogLoadParams & {
  getConfig?: () => GatewayModelCatalogConfig;
  loadPublishedPreparedModelCatalogOwnerSnapshot?: LoadPublishedPreparedModelCatalogOwnerSnapshot;
  refreshFullCatalog?: LoadPreparedModelCatalogParams["refreshFullCatalog"];
};
type LoadPreparedGatewayModelCatalogParams = LoadGatewayModelCatalogParams & {
  authScope?: PreparedModelRuntimeAuthScope;
  refreshAuth?: boolean;
};
type ReadPreparedGatewayModelCatalogParams = LoadGatewayModelCatalogParams & {
  includeSessionRowPolicy?: boolean;
};

async function loadGatewayModelCatalogOwnerSnapshot(
  params?: LoadPreparedGatewayModelCatalogParams,
): Promise<{
  candidate: PublishedModelCatalogOwnerCandidate;
  owner: ResolvedPublishedModelCatalogOwner & {
    authMaterializations: PreparedGatewayModelCatalogSnapshot["authMaterializations"];
  };
}> {
  const loadOwner = await (params?.loadPublishedPreparedModelCatalogOwnerSnapshot ??
    import("../agents/prepared-model-catalog.js").then(
      (module) => module.loadPublishedPreparedModelCatalogOwnerSnapshot,
    ));
  const candidate = await loadOwner({
    ...(params?.agentId ? { agentId: params.agentId } : {}),
    ...(params?.agentDir ? { agentDir: params.agentDir } : {}),
    config: (params?.getConfig ?? getRuntimeConfig)(),
    readOnly: params?.readOnly !== false,
    ...(params?.refreshFullCatalog !== undefined
      ? { refreshFullCatalog: params.refreshFullCatalog }
      : {}),
    ...(params?.providerDiscoveryProviderIds
      ? { providerDiscoveryProviderIds: params.providerDiscoveryProviderIds }
      : {}),
    ...(params?.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  const owner = resolvePublishedModelCatalogOwner(candidate);
  return {
    candidate,
    owner: {
      ...owner,
      authMaterializations: getPreparedModelRuntimeAuthMaterializations(candidate),
    },
  };
}

function projectPreparedGatewayModelCatalogSnapshot(
  owner: ResolvedPublishedModelCatalogOwner,
  authMaterializations: PreparedGatewayModelCatalogSnapshot["authMaterializations"],
  refreshedAuth?: Awaited<ReturnType<typeof loadPreparedModelRuntimeAuth>>,
): PreparedGatewayModelCatalogSnapshot {
  const authStore = refreshedAuth?.authStore ?? owner.authStore;
  const registry = owner.pluginRegistry;
  const snapshot: PreparedGatewayModelCatalogSnapshot = {
    ...owner.modelCatalog,
    agentId: owner.agentId,
    agentDir: owner.agentDir,
    catalogComplete: isPreparedModelCatalogFull(owner.modelCatalog),
    workspaceDir: owner.workspaceDir,
    config: owner.config,
    authModes: refreshedAuth?.authModes ?? owner.authModes,
    authStore,
    oauthRefreshConfigured: registry
      ? captureOAuthRefreshConfigured(
          Object.entries(authStore.profiles),
          owner.config,
          (provider) =>
            findProviderRuntimeRegistrationInRegistry({
              registry,
              provider,
              ownerRefs: [],
            })?.provider.isOAuthRefreshConfigured,
        )
      : undefined,
    metadataSnapshot: owner.metadataSnapshot,
    authMaterializations,
    pluginRegistry: owner.pluginRegistry,
    isCurrent: owner.isCurrent,
    observationConfig: owner.observationConfig,
    accountCatalog: owner.accountCatalog,
  };
  copyPreparedModelFullCatalogAuth(owner.modelCatalog, snapshot);
  return snapshot;
}

export async function loadPreparedGatewayModelCatalogSnapshot(
  params?: LoadPreparedGatewayModelCatalogParams,
): Promise<PreparedGatewayModelCatalogSnapshot> {
  for (;;) {
    const { candidate, owner } = await loadGatewayModelCatalogOwnerSnapshot(params);
    const refreshedAuth = params?.refreshAuth
      ? await loadPreparedModelRuntimeAuth(
          candidate,
          params.authScope ?? {
            providerIds: owner.modelCatalog.entries.map((entry) => entry.provider),
          },
        )
      : undefined;
    let modelCatalog = owner.modelCatalog;
    const providerIds = params?.providerDiscoveryProviderIds;
    if (providerIds?.length) {
      if (!owner.isCurrent()) {
        continue;
      }
      const { loadPreparedModelCatalogSnapshot: loadScoped } =
        await import("../agents/prepared-model-catalog.js");
      modelCatalog = await loadScoped({
        agentId: owner.agentId,
        agentDir: owner.agentDir,
        config: owner.config,
        providerDiscoveryProviderIds: providerIds,
        readOnly: true,
        ...(params?.scopedLiveProviderDiscovery ? { scopedLiveProviderDiscovery: true } : {}),
        workspaceDir: owner.workspaceDir,
      });
      if (!owner.isCurrent()) {
        continue;
      }
    }
    return projectPreparedGatewayModelCatalogSnapshot(
      { ...owner, modelCatalog },
      owner.authMaterializations,
      refreshedAuth,
    );
  }
}

export async function loadGatewayModelCatalogSnapshot(
  params?: LoadGatewayModelCatalogParams,
): Promise<GatewayModelCatalogSnapshot> {
  const {
    authModes: _authModes,
    authStore: _authStore,
    oauthRefreshConfigured: _oauthRefreshConfigured,
    metadataSnapshot: _metadataSnapshot,
    authMaterializations: _authMaterializations,
    pluginRegistry: _pluginRegistry,
    isCurrent: _isCurrent,
    observationConfig: _observationConfig,
    accountCatalog: _accountCatalog,
    ...snapshot
  } = await loadPreparedGatewayModelCatalogSnapshot(params);
  return snapshot;
}

export async function loadGatewayModelCatalog(
  params?: LoadGatewayModelCatalogParams,
): Promise<GatewayModelChoice[]> {
  return (await loadGatewayModelCatalogSnapshot(params)).entries;
}

function readPreparedGatewayModelCatalogSync(
  getPreparedModelCatalogOwnerSnapshot: typeof import("../agents/prepared-model-catalog.js").getPreparedModelCatalogOwnerSnapshot,
  config: GatewayModelCatalogConfig,
  params?: ReadPreparedGatewayModelCatalogParams,
): PreparedGatewayModelCatalog | undefined {
  const owner = getPreparedModelCatalogOwnerSnapshot({
    ...(params?.agentId ? { agentId: params.agentId } : {}),
    ...(params?.agentDir ? { agentDir: params.agentDir } : {}),
    config,
    readOnly: true,
    ...(params?.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  if (!owner) {
    return undefined;
  }
  const catalog = owner.readFullModelCatalog?.() ?? owner.modelCatalog;
  return createPreparedGatewayModelCatalog({
    config,
    entries: catalog.entries,
    routeVariants: catalog.routeVariants,
    pluginRegistry: owner.pluginRegistry,
    metadataSnapshot: owner.metadataSnapshot,
    includeSessionRowPolicy: params?.includeSessionRowPolicy,
  });
}

export async function readPreparedGatewayModelCatalog(
  params?: ReadPreparedGatewayModelCatalogParams,
): Promise<PreparedGatewayModelCatalog | undefined> {
  const { getPreparedModelCatalogOwnerSnapshot } =
    await import("../agents/prepared-model-catalog.js");
  return readPreparedGatewayModelCatalogSync(
    getPreparedModelCatalogOwnerSnapshot,
    (params?.getConfig ?? getRuntimeConfig)(),
    params,
  );
}

export async function readPreparedGatewayModelCatalogBatch(
  agentIds: readonly string[],
  params?: Pick<ReadPreparedGatewayModelCatalogParams, "getConfig" | "includeSessionRowPolicy">,
): Promise<PreparedGatewayModelCatalogReadResult[]> {
  if (agentIds.length === 0) {
    return [];
  }
  const { getPreparedModelCatalogOwnerSnapshot, withPreparedModelRuntimeReadBatch } =
    await import("../agents/prepared-model-catalog.js");
  const config = (params?.getConfig ?? getRuntimeConfig)();
  return withPreparedModelRuntimeReadBatch(() =>
    withAgentRosterFactsBatch(config, () =>
      agentIds.map((agentId): PreparedGatewayModelCatalogReadResult => {
        try {
          return {
            status: "fulfilled",
            value: readPreparedGatewayModelCatalogSync(
              getPreparedModelCatalogOwnerSnapshot,
              config,
              {
                agentId,
                includeSessionRowPolicy: params?.includeSessionRowPolicy,
              },
            ),
          };
        } catch (reason) {
          return { status: "rejected", reason };
        }
      }),
    ),
  );
}

export async function readPreparedGatewayModelCatalogOwnerSnapshot(
  params?: LoadGatewayModelCatalogParams,
): Promise<PreparedGatewayModelCatalogSnapshot | undefined> {
  const {
    getPublishedPreparedModelCatalogOwnerSnapshot,
    getPendingPreparedModelRuntimeReplacement,
    materializePreparedModelCatalogOwner,
  } = await import("../agents/prepared-model-catalog.js");
  const replacement = getPendingPreparedModelRuntimeReplacement();
  if (replacement) {
    await replacement;
  }
  const config = (params?.getConfig ?? getRuntimeConfig)();
  const candidate = getPublishedPreparedModelCatalogOwnerSnapshot({
    ...(params?.agentId ? { agentId: params.agentId } : {}),
    ...(params?.agentDir ? { agentDir: params.agentDir } : {}),
    config,
    ...(params?.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  if (!candidate) {
    return undefined;
  }
  const published = materializePreparedModelCatalogOwner(candidate);
  const owner = resolvePublishedModelCatalogOwner(published);
  return projectPreparedGatewayModelCatalogSnapshot(
    owner,
    getPreparedModelRuntimeAuthMaterializations(published),
  );
}

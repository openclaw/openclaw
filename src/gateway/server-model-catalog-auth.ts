import type { RuntimeAuthMaterialization } from "../agents/auth-profiles/runtime-materializations.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import type { LoadPreparedModelCatalogParams } from "../agents/prepared-model-catalog.js";
import type { ResolvedPublishedModelCatalogOwner } from "../agents/prepared-model-catalog.types.js";
import type { PreparedModelRuntimeAuthScope } from "../agents/prepared-model-runtime-auth.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import type { GatewayModelCatalogSnapshot } from "./server-model-catalog.types.js";

export type PreparedGatewayModelCatalogSnapshot = GatewayModelCatalogSnapshot &
  Pick<
    ResolvedPublishedModelCatalogOwner,
    | "authModes"
    | "authStore"
    | "metadataSnapshot"
    | "pluginRegistry"
    | "isCurrent"
    | "observationConfig"
    | "accountCatalog"
  > & {
    authMaterializations: readonly RuntimeAuthMaterialization[];
    oauthRefreshConfigured?: ReadonlyMap<string, boolean>;
  };

type GatewayModelCatalogReadParams = {
  agentId?: string;
  agentDir?: string;
  authScope?: PreparedModelRuntimeAuthScope;
  readOnly?: boolean;
  refreshAuth?: boolean;
  refreshFullCatalog?: LoadPreparedModelCatalogParams["refreshFullCatalog"];
  providerDiscoveryProviderIds?: readonly string[];
  workspaceDir?: string;
};

type GatewayModelCatalogPrivateAccess = {
  loadDeferred: (
    params?: GatewayModelCatalogReadParams,
  ) => Promise<PreparedGatewayModelCatalogSnapshot>;
  readPrepared: (
    params?: Omit<GatewayModelCatalogReadParams, "readOnly">,
  ) => Promise<PreparedGatewayModelCatalogSnapshot | undefined>;
};

const privateAccessByLoader = new WeakMap<
  GatewayRequestContext["loadGatewayModelCatalogSnapshot"],
  GatewayModelCatalogPrivateAccess
>();

export function registerGatewayModelCatalogPrivateAccess(
  loader: GatewayRequestContext["loadGatewayModelCatalogSnapshot"],
  access: GatewayModelCatalogPrivateAccess,
): void {
  privateAccessByLoader.set(loader, access);
}

export type SessionPatchCatalog = ModelCatalogSnapshot & {
  profileProviders?: ReadonlyMap<string, string>;
};

export async function loadSessionPatchCatalog(
  context: Pick<GatewayRequestContext, "loadGatewayModelCatalogSnapshot">,
  agentId: string,
  model: string | null | undefined,
): Promise<SessionPatchCatalog> {
  const access = privateAccessByLoader.get(context.loadGatewayModelCatalogSnapshot);
  if (!access || !model?.includes("@")) {
    return context.loadGatewayModelCatalogSnapshot({ agentId });
  }
  const { entries, routeVariants, authStore } = await access.loadDeferred({ agentId });
  const profileProviders = new Map(
    Object.entries(authStore.profiles).map(([id, credential]) => [id, credential.provider]),
  );
  return { entries, routeVariants, profileProviders };
}

function requirePrivateAccess(
  context: Pick<GatewayRequestContext, "loadGatewayModelCatalogSnapshot">,
): GatewayModelCatalogPrivateAccess {
  const access = privateAccessByLoader.get(context.loadGatewayModelCatalogSnapshot);
  if (!access) {
    throw new Error("Gateway model catalog loader omitted prepared owner access");
  }
  return access;
}

export async function loadDeferredCatalog(
  context: Pick<GatewayRequestContext, "loadGatewayModelCatalogSnapshot">,
  agentId: string,
  options: Pick<
    GatewayModelCatalogReadParams,
    "authScope" | "readOnly" | "refreshAuth" | "refreshFullCatalog" | "providerDiscoveryProviderIds"
  >,
): Promise<PreparedGatewayModelCatalogSnapshot> {
  return await requirePrivateAccess(context).loadDeferred({ agentId, ...options });
}

export async function readPreparedCatalog(
  context: Pick<GatewayRequestContext, "loadGatewayModelCatalogSnapshot">,
  agentId: string,
): Promise<PreparedGatewayModelCatalogSnapshot | undefined> {
  return await requirePrivateAccess(context).readPrepared({ agentId });
}

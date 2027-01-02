import { expectDefined } from "@openclaw/normalization-core";
import { vi } from "vitest";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION } from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  getPreparedRuntimeAuthProfileStoreSnapshot,
  loadAuthProfileStoreWithoutExternalProfiles,
} from "../../agents/auth-profiles.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type { PreparedModelRuntimeAuth } from "../../agents/prepared-model-runtime-auth.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  type PreparedGatewayModelCatalogSnapshot,
  registerGatewayModelCatalogPrivateAccess,
} from "../server-model-catalog-auth.js";
import { modelsHandlers } from "./models.js";
import type { RespondFn } from "./types.js";

export function requestModelsList(params: {
  view?: "default" | "configured" | "provider-config" | "all";
  provider?: string;
  sessionKey?: string;
  agentId?: string;
  runtimeConfig?: OpenClawConfig;
  getRuntimeConfig?: () => OpenClawConfig;
  readPublishedRows?: () => ModelCatalogEntry[] | undefined;
  metadataSnapshot?: PluginMetadataSnapshot;
  loadGatewayModelCatalog: (params?: {
    agentId?: string;
    agentDir?: string;
    readOnly?: boolean;
    refreshFullCatalog?: boolean | "wait";
    workspaceDir?: string;
  }) => Promise<Array<Record<string, unknown>>>;
  includeDefaultModels?: boolean;
  includeProviderCapabilities?: boolean;
  deferredAuth?: Promise<PreparedModelRuntimeAuth>;
  refresh?: boolean;
  clientCaps?: string[];
  publishedCatalog?: ModelCatalogEntry[];
  catalogComplete?: boolean;
  preparedAuthModes?: PreparedModelRuntimeAuth["authModes"];
  pluginRegistry?: PreparedGatewayModelCatalogSnapshot["pluginRegistry"];
}) {
  const respond = vi.fn();
  const runtimeConfig = params.runtimeConfig ?? {};
  const getRuntimeConfig = params.getRuntimeConfig ?? (() => runtimeConfig);
  const resolveOwnerFacts = () => {
    const config = getRuntimeConfig();
    const agentId = params.agentId ?? resolveDefaultAgentId(config);
    const agentDir = resolveAgentDir(config, agentId);
    return {
      agentId,
      agentDir,
      workspaceDir: agentDir,
      config,
      observationConfig: config,
      isCurrent: () => getRuntimeConfig() === config,
      authModes: params.preparedAuthModes ?? {},
      authStore:
        getPreparedRuntimeAuthProfileStoreSnapshot(agentDir) ??
        loadAuthProfileStoreWithoutExternalProfiles(agentDir, { allowKeychainPrompt: false }),
      metadataSnapshot:
        params.metadataSnapshot ?? loadManifestMetadataSnapshot({ config, env: process.env }),
      ...(params.pluginRegistry ? { pluginRegistry: params.pluginRegistry } : {}),
    };
  };
  const loadSnapshot = async (loadParams: Parameters<typeof params.loadGatewayModelCatalog>[0]) => {
    const entries = await params.loadGatewayModelCatalog(loadParams);
    const owner = resolveOwnerFacts();
    return {
      ...owner,
      ...(loadParams?.agentId ? { agentId: loadParams.agentId } : {}),
      catalogComplete: params.catalogComplete ?? loadParams?.readOnly === false,
      entries,
      routeVariants: entries,
      authMaterializations: [],
    } as unknown as PreparedGatewayModelCatalogSnapshot;
  };
  const loadGatewayModelCatalogSnapshot = async (
    loadParams: Parameters<typeof params.loadGatewayModelCatalog>[0],
  ) => loadSnapshot(loadParams);
  let published: PreparedGatewayModelCatalogSnapshot | undefined;
  registerGatewayModelCatalogPrivateAccess(loadGatewayModelCatalogSnapshot, {
    loadDeferred: async (loadParams) => {
      const snapshot = await loadSnapshot(loadParams);
      published = snapshot;
      if (!params.deferredAuth) {
        return snapshot;
      }
      published = { ...snapshot, ...(await params.deferredAuth) };
      return published;
    },
    readPrepared: async () => {
      if (published && published.config === getRuntimeConfig()) {
        const entries = params.readPublishedRows?.();
        return entries ? { ...published, entries, routeVariants: entries } : published;
      }
      published = params.publishedCatalog
        ? {
            ...resolveOwnerFacts(),
            catalogComplete: false,
            entries: params.publishedCatalog,
            routeVariants: params.publishedCatalog,
            authMaterializations: [],
          }
        : await loadSnapshot({ agentId: params.agentId, readOnly: true });
      return published;
    },
  });
  const requestParams = {
    ...(params.view === undefined ? {} : { view: params.view }),
    ...(params.provider ? { provider: params.provider } : {}),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.includeDefaultModels === undefined
      ? {}
      : { includeDefaultModels: params.includeDefaultModels }),
    ...(params.refresh ? { refresh: true } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.includeProviderCapabilities ? { includeProviderCapabilities: true } : {}),
  };
  const request = expectDefined(
    modelsHandlers["models.list"],
    'modelsHandlers["models.list"] test invariant',
  )({
    req: {
      type: "req",
      id: `req-models-list-${params.view}`,
      method: "models.list",
      params: requestParams,
    },
    params: requestParams,
    respond: respond as RespondFn,
    client: params.clientCaps
      ? {
          connect: {
            minProtocol: PROTOCOL_VERSION,
            maxProtocol: PROTOCOL_VERSION,
            role: "operator",
            scopes: ["operator.admin"],
            client: {
              id: GATEWAY_CLIENT_NAMES.TEST,
              version: "test",
              platform: "test",
              mode: GATEWAY_CLIENT_MODES.CLI,
            },
            caps: params.clientCaps,
          },
        }
      : null,
    isWebchatConnect: () => false,
    context: {
      getRuntimeConfig,
      loadGatewayModelCatalog: params.loadGatewayModelCatalog,
      loadGatewayModelCatalogSnapshot,
      logGateway: {
        debug: vi.fn(),
        warn: vi.fn(),
      },
    } as never,
  });
  return { request, respond };
}

export async function listModels(params: Parameters<typeof requestModelsList>[0]) {
  const { request, respond } = requestModelsList(params);
  await request;
  return respond;
}

export function catalogLoader(entries: Array<Record<string, unknown>>) {
  return vi.fn(async () => entries);
}

export function createModelsListClient(metadataSnapshot: PluginMetadataSnapshot) {
  return {
    requestModelsList: (params: Parameters<typeof requestModelsList>[0]) =>
      requestModelsList({ ...params, metadataSnapshot }),
    listModels: (params: Parameters<typeof listModels>[0]) =>
      listModels({ ...params, metadataSnapshot }),
  };
}

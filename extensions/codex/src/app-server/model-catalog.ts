import type { AgentHarnessModelCatalogParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import type { ProviderCatalogOutcome } from "openclaw/plugin-sdk/provider-catalog-shared";
import { CODEX_MODEL_CACHE_TTL_MS, rememberCodexAccessProgramCatalog } from "./access-program.js";
import {
  resolveCodexAppServerAuthProfileId,
  resolveCodexAppServerAuthProfileStore,
} from "./auth-profile.js";
import {
  isCodexAppServerIndeterminateRequestCancellationError,
  type CodexAppServerClient,
} from "./client.js";
import { readCodexConfigValue } from "./config-layer-policy.js";
import { readCodexPluginConfig } from "./config-parsing.js";
import { resolveCodexAppServerRuntimeOptions } from "./config-runtime.js";
import { isCodexAppServerProxyLaunch, readCodexAppServerConfigOptions } from "./launch-args.js";
import { buildCodexRuntimeModelParams } from "./model-runtime.js";
import {
  DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  listAllCodexAppServerModels,
  type CodexAppServerModel,
} from "./models.js";
import { probeCodexNativeAuth } from "./native-auth.js";
import {
  isJsonObject,
  type CodexConfigReadResponse,
  type CodexGetAccountResponse,
} from "./protocol.js";
import { withCodexAppServerJsonClient } from "./request.js";
import { isCodexResponsesOAuthCredential } from "./responses-oauth.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  captureSharedCodexAppServerCatalogLifetime,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";
import { resolveCodexAppServerSpawnEnv } from "./transport-stdio.js";

type ModelInputType = NonNullable<ModelCatalogEntry["input"]>[number];
const INPUT_TYPES: ReadonlySet<string> = new Set(["text", "image", "audio", "video", "document"]);

const SUBSCRIPTION_ROUTE = {
  api: "openai-chatgpt-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
} as const;

function isBuiltInSubscriptionConfig(response: CodexConfigReadResponse | undefined): boolean {
  const config = response?.config;
  if (!isJsonObject(config)) {
    return false;
  }
  const chatgptBaseUrl = config.chatgpt_base_url;
  return (
    (config.model_provider == null || config.model_provider === "openai") &&
    config.openai_base_url == null &&
    config.model_catalog_json == null &&
    readCodexConfigValue(config, "model_providers.openai") == null &&
    (chatgptBaseUrl == null ||
      chatgptBaseUrl === "https://chatgpt.com/backend-api" ||
      chatgptBaseUrl === "https://chatgpt.com/backend-api/")
  );
}

function isModelInputType(value: string): value is ModelInputType {
  return INPUT_TYPES.has(value);
}

function codexAppServerModelsToCatalogEntries(
  models: readonly CodexAppServerModel[],
  runtime: string,
  pinnedCatalog: boolean,
): ModelCatalogEntry[] {
  return models.map((model, providerOrder) => {
    const input = model.inputModalities.filter(isModelInputType);
    const runtimeParams = buildCodexRuntimeModelParams(model.id, model.model);
    return {
      provider: "openai",
      id: model.id,
      name: model.displayName ?? model.id,
      providerOrder,
      nativeRuntime: runtime,
      reasoning: model.supportedReasoningEfforts.length > 0,
      ...(input.length > 0 ? { input } : {}),
      ...(runtimeParams ? { params: runtimeParams } : {}),
      compat: {
        ...(pinnedCatalog && model.serviceTiers && { supportedServiceTiers: model.serviceTiers }),
        supportsReasoningEffort: model.supportedReasoningEfforts.length > 0,
        supportedReasoningEfforts: model.supportedReasoningEfforts,
      },
    };
  });
}

export function createCodexAppServerModelCatalog(runtime: string) {
  type Discovery = {
    models: CodexAppServerModel[];
    client: CodexAppServerClient;
    account: string;
    isCurrent: () => boolean;
    listedAt: number;
    observedRoute?: typeof SUBSCRIPTION_ROUTE;
    accountType?: "apiKey" | "chatgpt";
  };
  type Observation = {
    pluginConfig: unknown;
    authProfileId?: string;
    discovery?: Discovery;
    models?: ReadonlySet<string>;
    accountType?: "apiKey" | "chatgpt";
    authMode?: string;
    isCurrent?: () => boolean;
  };
  const scopes = new WeakMap<AgentHarnessModelCatalogParams["config"], Map<string, Observation>>();
  const scopeKey = (params: AgentHarnessModelCatalogParams) =>
    JSON.stringify([params.agentId, params.agentDir, params.workspaceDir]);
  let disposed = false;
  return {
    dispose() {
      disposed = true;
    },
    read(
      params: AgentHarnessModelCatalogParams & {
        provider: string;
        modelId: string;
        authProfileId?: string;
      },
      pluginConfig: unknown,
    ) {
      const observation = scopes.get(params.config)?.get(scopeKey(params));
      return !disposed &&
        params.provider === "openai" &&
        observation !== undefined &&
        observation.pluginConfig === pluginConfig &&
        observation.models?.has(params.modelId) &&
        observation.accountType &&
        observation.isCurrent?.()
        ? {
            accountType: observation.accountType,
            ...(observation.authMode ? { authMode: observation.authMode } : {}),
            ...(params.authProfileId &&
              params.authProfileId === observation.authProfileId &&
              observation.discovery?.observedRoute && {
                observedRoute: observation.discovery.observedRoute,
              }),
          }
        : undefined;
    },
    async load(
      params: AgentHarnessModelCatalogParams,
      pluginConfig: unknown,
    ): Promise<{ entries: ModelCatalogEntry[]; outcomes?: ProviderCatalogOutcome[] }> {
      if (disposed) {
        return { entries: [] };
      }
      let observations = scopes.get(params.config);
      if (!observations) {
        observations = new Map();
        scopes.set(params.config, observations);
      }
      const key = scopeKey(params);
      const previous = observations.get(key);
      const observation: Observation = { pluginConfig };
      observations.set(key, observation);
      const configured = readCodexPluginConfig(pluginConfig);
      const discovery = configured.discovery;
      if (discovery?.enabled === false) {
        return { entries: [] };
      }
      const options = resolveCodexAppServerRuntimeOptions({ pluginConfig: configured });
      const ownsLocalProcess =
        options.start.transport === "stdio" && !isCodexAppServerProxyLaunch(options.start.args);
      const authProfileStore =
        ownsLocalProcess && options.start.homeScope === "agent"
          ? await resolveCodexAppServerAuthProfileStore({
              agentDir: params.agentDir,
              config: params.config,
            })
          : undefined;
      const authProfileId = authProfileStore
        ? resolveCodexAppServerAuthProfileId({ store: authProfileStore, config: params.config })
        : undefined;
      observation.authProfileId = authProfileId;
      const reusable =
        previous &&
        previous.pluginConfig === pluginConfig &&
        previous.authProfileId === authProfileId
          ? previous.discovery
          : undefined;
      const credential = authProfileId ? authProfileStore?.profiles[authProfileId] : undefined;
      if (isCodexResponsesOAuthCredential(credential)) {
        return { entries: [] };
      }
      const usesNativeHome = ownsLocalProcess && options.start.homeScope === "user";
      const native = usesNativeHome
        ? await probeCodexNativeAuth({ pluginConfig: configured })
        : undefined;
      if ((usesNativeHome && !native) || disposed || observations.get(key) !== observation) {
        return { entries: [] };
      }
      const { start } = options;
      const pinnedCatalog =
        ownsLocalProcess &&
        readCodexAppServerConfigOptions(start.args).some(
          ({ name, value }) =>
            (name === "-c" || name === "--config") &&
            /^\s*model_catalog_json\s*=/u.test(value ?? ""),
        );
      const canObserveSubscription =
        credential?.type === "oauth" &&
        credential.provider === "openai" &&
        credential.authFlow === undefined &&
        !pinnedCatalog &&
        !resolveCodexAppServerSpawnEnv(start).OPENAI_BASE_URL;
      const timeoutMs = discovery?.timeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS;
      const result = await withCodexAppServerJsonClient(
        {
          startOptions: start,
          pluginConfig: configured,
          config: params.config,
          agentDir: params.agentDir,
          timeoutMs,
          ...(authProfileStore ? { authProfileStore, authProfileId } : {}),
          ...(ownsLocalProcess && start.homeScope === "agent" && !authProfileId
            ? { authRequirement: "environment-api-key" as const }
            : {}),
        },
        async (request, client): Promise<Discovery> => {
          try {
            const startupIsCurrent = captureSharedCodexAppServerCatalogLifetime(client);
            let current = await request<CodexGetAccountResponse>({
              method: "account/read",
              requestParams: { refreshToken: false },
            });
            if (!startupIsCurrent()) {
              current = await request<CodexGetAccountResponse>({
                method: "account/read",
                requestParams: { refreshToken: false },
              });
            }
            const account = JSON.stringify(current);
            if (
              reusable?.client === client &&
              reusable.account === account &&
              reusable.isCurrent() &&
              performance.now() - reusable.listedAt < CODEX_MODEL_CACHE_TTL_MS
            ) {
              return reusable;
            }
            const isCurrent = captureSharedCodexAppServerCatalogLifetime(client);
            const listedAt = performance.now();
            const listed = await listAllCodexAppServerModels({
              request,
              limit: 100,
              includeHidden: true,
            });
            // A native model ID alone says nothing about its inference endpoint.
            const effectiveConfig =
              canObserveSubscription &&
              current.requiresOpenaiAuth &&
              current.account?.type === "chatgpt"
                ? await request<CodexConfigReadResponse>({
                    method: "config/read",
                    requestParams: { cwd: params.workspaceDir, includeLayers: false },
                  }).catch((error: unknown) => {
                    // An answered config error leaves the catalog usable without route evidence.
                    if (error instanceof CodexAppServerRpcError) {
                      return undefined;
                    }
                    throw error;
                  })
                : undefined;
            const settled = await request<CodexGetAccountResponse>({
              method: "account/read",
              requestParams: { refreshToken: false },
            });
            const observedType = settled.account?.type;
            const accountType = settled.requiresOpenaiAuth
              ? observedType === "apiKey" || observedType === "chatgpt"
                ? observedType
                : undefined
              : undefined;
            const sameAccount = account === JSON.stringify(settled);
            return {
              models: listed.models,
              client,
              account,
              isCurrent: () => sameAccount && isCurrent(),
              listedAt,
              accountType,
              ...(sameAccount &&
                accountType === "chatgpt" &&
                isBuiltInSubscriptionConfig(effectiveConfig) && {
                  observedRoute: SUBSCRIPTION_ROUTE,
                }),
            };
          } catch (error) {
            if (isCodexAppServerIndeterminateRequestCancellationError(error)) {
              retireSharedCodexAppServerClientIfCurrent(client);
            }
            throw error;
          }
        },
      );
      if (disposed || observations.get(key) !== observation || !result.isCurrent()) {
        return { entries: [] };
      }
      observation.discovery = result;
      rememberCodexAccessProgramCatalog(result.client, result);
      const models = result.models.filter(
        (model) =>
          !model.hidden ||
          params.configuredModelRefs?.some(
            (ref) => ref.provider === "openai" && ref.model === model.id,
          ),
      );
      observation.models = new Set(models.map((model) => model.id));
      observation.accountType =
        !usesNativeHome ||
        (native?.mode === "api-key" && result.accountType === "apiKey") ||
        ((native?.mode === "oauth" || native?.mode === "token") && result.accountType === "chatgpt")
          ? result.accountType
          : undefined;
      observation.isCurrent = result.isCurrent;
      observation.authMode =
        observation.accountType === "apiKey"
          ? "api_key"
          : observation.accountType === "chatgpt" &&
              (native?.mode === "oauth" || native?.mode === "token")
            ? native.mode
            : undefined;
      return {
        entries: codexAppServerModelsToCatalogEntries(models, runtime, pinnedCatalog),
        outcomes: [
          {
            provider: "openai",
            status: observation.accountType ? "ready" : "unavailable",
            ...(observation.accountType
              ? {
                  modelAccessPrograms: models.flatMap((model) =>
                    model.availableAccessPrograms
                      ? [
                          {
                            modelId: model.id,
                            runtimeId: runtime,
                            cyber: model.availableAccessPrograms.cyber,
                          },
                        ]
                      : [],
                  ),
                }
              : {}),
          },
        ],
      };
    },
  };
}

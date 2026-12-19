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
import type { CodexGetAccountResponse } from "./protocol.js";
import { withCodexAppServerJsonClient } from "./request.js";
import { isCodexResponsesOAuthCredential } from "./responses-oauth.js";
import {
  captureSharedCodexAppServerCatalogLifetime,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";

type ModelInputType = NonNullable<ModelCatalogEntry["input"]>[number];
const INPUT_TYPES: ReadonlySet<string> = new Set(["text", "image", "audio", "video", "document"]);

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
  const currentObservation = (
    params: AgentHarnessModelCatalogParams & { provider: string },
    pluginConfig: unknown,
  ) => {
    const observation = scopes.get(params.config)?.get(scopeKey(params));
    if (
      disposed ||
      params.provider !== "openai" ||
      observation === undefined ||
      observation.pluginConfig !== pluginConfig ||
      !observation.accountType ||
      !observation.isCurrent?.()
    ) {
      return undefined;
    }
    return observation;
  };
  return {
    dispose() {
      disposed = true;
    },
    read(
      params: AgentHarnessModelCatalogParams & { provider: string; modelId: string },
      pluginConfig: unknown,
    ) {
      const observation = currentObservation(params, pluginConfig);
      const accountType = observation?.models?.has(params.modelId)
        ? observation.accountType
        : undefined;
      return accountType
        ? {
            accountType,
            ...(observation?.authMode ? { authMode: observation.authMode } : {}),
          }
        : undefined;
    },
    readAccountAuthMode(
      params: AgentHarnessModelCatalogParams & { provider: string },
      pluginConfig: unknown,
    ) {
      const mode = currentObservation(params, pluginConfig)?.authMode;
      return mode === "oauth" || mode === "token" || mode === "api_key" ? mode : undefined;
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
      if (isCodexResponsesOAuthCredential(authProfileStore?.profiles[authProfileId ?? ""])) {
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
      const pinnedCatalog =
        ownsLocalProcess &&
        readCodexAppServerConfigOptions(start.args).some(
          ({ name, value }) =>
            (name === "-c" || name === "--config") &&
            /^\s*model_catalog_json\s*=/u.test(value ?? ""),
        );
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

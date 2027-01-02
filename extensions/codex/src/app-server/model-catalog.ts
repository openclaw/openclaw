import type { AgentHarnessModelCatalogParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  resolveOpenAICodexAuthIdentity,
  type AuthProfileStore,
} from "openclaw/plugin-sdk/provider-auth";
import type { ProviderCatalogOutcome } from "openclaw/plugin-sdk/provider-catalog-shared";
import { resolveCodexChatgptUserId } from "openclaw/plugin-sdk/provider-oauth-runtime";
import { rememberCodexAccessProgramCatalog } from "./access-program.js";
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
import { ownsCodexAppServerProcess, readCodexAppServerConfigOptions } from "./launch-args.js";
import { buildCodexRuntimeModelParams } from "./model-runtime.js";
import {
  CODEX_MODEL_CACHE_TTL_MS,
  DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  listAllCodexAppServerModels,
  startCodexModelListing,
  type CodexModelListing,
  type CodexAppServerModel,
} from "./models.js";
import { probeCodexNativeAuth } from "./native-auth.js";
import {
  isJsonObject,
  type CodexConfigReadResponse,
  type CodexGetAccountResponse,
} from "./protocol.js";
import { withCodexAppServerJsonClient, type CodexAppServerScopedRequest } from "./request.js";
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

function resolveSharedCatalogProfileId(
  store: AuthProfileStore | undefined,
  accountId: string | undefined,
  userId: string | undefined,
): string | undefined {
  if (!store || !accountId) {
    return undefined;
  }
  let match: string | undefined;
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (credential.provider !== "openai" || credential.type === "api_key") {
      continue;
    }
    const identity = resolveOpenAICodexAuthIdentity(
      credential.type === "oauth" ? credential : { access: credential.token ?? "" },
    );
    const access = credential.type === "oauth" ? credential.access : (credential.token ?? "");
    if (identity.accountId === accountId && resolveCodexChatgptUserId(access) === userId) {
      if (match) {
        return undefined;
      }
      match = profileId;
    }
  }
  return match;
}

const OPENAI_PLATFORM_BASE_URL = "https://api.openai.com/v1";
type CatalogScope = "account" | "platform" | "pinned" | "unknown";

function hasPinnedCatalogArgument(args: readonly string[]): boolean {
  return readCodexAppServerConfigOptions(args).some(
    ({ name, value }) =>
      (name === "-c" || name === "--config") && /^\s*model_catalog_json\s*=/u.test(value ?? ""),
  );
}

async function readCatalogScope(
  request: CodexAppServerScopedRequest,
  localArgs?: readonly string[],
): Promise<CatalogScope> {
  try {
    const response = await request<CodexConfigReadResponse>({
      method: "config/read",
      requestParams: { includeLayers: false, cwd: "." },
    });
    const config = response?.config;
    if (isJsonObject(config)) {
      if (typeof config.model_catalog_json === "string") {
        return "pinned";
      }
      const baseUrl = config.openai_base_url;
      return (config.model_provider == null || config.model_provider === "openai") &&
        (baseUrl == null ||
          baseUrl === OPENAI_PLATFORM_BASE_URL ||
          baseUrl === `${OPENAI_PLATFORM_BASE_URL}/`) &&
        (config.model_providers == null ||
          (isJsonObject(config.model_providers) &&
            !Object.hasOwn(config.model_providers, "openai")))
        ? "platform"
        : "account";
    }
  } catch (error) {
    if (!(error instanceof CodexAppServerRpcError && error.method === "config/read")) {
      throw error;
    }
  }
  return localArgs && hasPinnedCatalogArgument(localArgs) ? "pinned" : "unknown";
}

function codexAppServerModelsToCatalogEntries(
  models: readonly CodexAppServerModel[],
  runtime: string,
  scope: CatalogScope,
  authProfileId: string | undefined,
  accountKey: string | null | undefined,
): ModelCatalogEntry[] {
  const accountScoped = scope === "account" || scope === "platform";
  return models.map((model, providerOrder) => {
    const input = model.inputModalities.filter(isModelInputType);
    const runtimeParams = buildCodexRuntimeModelParams(model.id, model.model);
    return {
      provider: "openai",
      id: model.id,
      name: model.displayName ?? model.id,
      providerOrder,
      nativeRuntime: runtime,
      ...(accountScoped &&
        authProfileId && {
          [Symbol.for("openclaw.internal.native-catalog-profile.v1")]: authProfileId,
        }),
      ...(accountScoped &&
        accountKey !== undefined && {
          [Symbol.for("openclaw.internal.native-catalog-account.v1")]: accountKey,
        }),
      reasoning: model.supportedReasoningEfforts.length > 0,
      ...(input.length > 0 ? { input } : {}),
      ...(runtimeParams ? { params: runtimeParams } : {}),
      compat: {
        ...(scope === "pinned" &&
          model.serviceTiers && { supportedServiceTiers: model.serviceTiers }),
        supportsReasoningEffort: model.supportedReasoningEfforts.length > 0,
        supportedReasoningEfforts: model.supportedReasoningEfforts,
      },
    };
  });
}

export function createCodexAppServerModelCatalog(runtime: string) {
  type Discovery = CodexModelListing & {
    models: CodexAppServerModel[];
    scope: CatalogScope;
    chatgptAccountId?: string;
    chatgptUserId?: string;
    client: CodexAppServerClient;
    account: string;
    isCurrent: () => boolean;
    observedRoute?: typeof SUBSCRIPTION_ROUTE;
    accountType?: "apiKey" | "chatgpt";
  };
  const catalogScopes = new WeakMap<
    CodexAppServerClient,
    Pick<Discovery, "account" | "isCurrent" | "scope">
  >();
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
      const ownsLocalProcess = ownsCodexAppServerProcess(options.start);
      const authProfileStore =
        options.start.homeScope === "agent"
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
      const canObserveSubscription =
        ownsLocalProcess &&
        credential?.type === "oauth" &&
        credential.provider === "openai" &&
        credential.authFlow === undefined &&
        !hasPinnedCatalogArgument(start.args) &&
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
              (!reusable.observedRoute || canObserveSubscription) &&
              performance.now() - reusable.listedAt < CODEX_MODEL_CACHE_TTL_MS
            ) {
              return reusable;
            }
            const isCurrent = captureSharedCodexAppServerCatalogLifetime(client);
            const retained = catalogScopes.get(client);
            const scope =
              retained?.account === account && retained.isCurrent()
                ? retained.scope
                : await readCatalogScope(request, ownsLocalProcess ? start.args : undefined);
            const listing = startCodexModelListing();
            const listed = await listAllCodexAppServerModels({
              request,
              limit: 100,
              includeHidden: true,
            });
            const effectiveConfig =
              canObserveSubscription &&
              scope !== "pinned" &&
              current.requiresOpenaiAuth &&
              current.account?.type === "chatgpt"
                ? await request<CodexConfigReadResponse>({
                    method: "config/read",
                    requestParams: { cwd: params.workspaceDir, includeLayers: false },
                  }).catch((error: unknown) => {
                    if (error instanceof CodexAppServerRpcError && error.method === "config/read") {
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
              scope,
              chatgptUserId: settled.userId ?? undefined,
              chatgptAccountId:
                accountType === "chatgpt" ? settled.workspaceRouting?.chatgptAccountId : undefined,
              client,
              account,
              isCurrent: () => sameAccount && isCurrent(),
              ...listing,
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
      const { account, isCurrent, scope } = result;
      if (scope !== "unknown") {
        catalogScopes.set(result.client, { account, isCurrent, scope });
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
      const catalogProfile = ownsLocalProcess
        ? authProfileId
        : resolveSharedCatalogProfileId(
            authProfileStore,
            result.chatgptAccountId,
            result.chatgptUserId,
          );
      const platformProfile =
        result.scope === "platform" &&
        ownsLocalProcess &&
        start.homeScope === "agent" &&
        !start.env?.CODEX_HOME?.trim() &&
        (start.env?.OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL) == null &&
        observation.accountType === "apiKey" &&
        authProfileId &&
        authProfileStore?.profiles[authProfileId]?.type === "api_key"
          ? authProfileId
          : undefined;
      const platformServiceTiers = platformProfile
        ? models.flatMap((model) =>
            model.serviceTiers?.length && model.id === model.model
              ? [
                  {
                    modelId: model.id,
                    runtimeId: runtime,
                    api: "openai-responses" as const,
                    baseUrl: OPENAI_PLATFORM_BASE_URL,
                    serviceTiers: model.serviceTiers,
                  },
                ]
              : [],
          )
        : [];
      return {
        entries: codexAppServerModelsToCatalogEntries(
          models,
          runtime,
          result.scope,
          catalogProfile,
          result.chatgptUserId && result.chatgptAccountId
            ? sha256Hex(JSON.stringify([result.chatgptUserId, result.chatgptAccountId]))
            : result.accountType === "apiKey"
              ? undefined
              : null,
        ),
        outcomes: [
          {
            provider: "openai",
            status: observation.accountType ? "ready" : "unavailable",
            ...(platformProfile && platformServiceTiers.length > 0
              ? { profileId: platformProfile, modelServiceTiers: platformServiceTiers }
              : {}),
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

import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  asPositiveSafeInteger,
  floorPositiveFiniteNumber as readPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { omitNullRequestHeaders } from "../../packages/llm-core/src/utils/request-headers.js";
import { resolveVendorModelFacts } from "../agents/bundled-model-identity-facts.js";
import { resolveDefaultModelMaxTokens } from "../agents/defaults.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { parseConfiguredModelVisibilityEntries } from "../agents/model-selection-shared.js";
import { readProviderJsonResponse } from "../agents/provider-http-errors.js";
import { resolveProviderTransportSsrFPolicy } from "../agents/provider-network-policy.js";
import {
  buildProviderRequestDispatcherPolicy,
  normalizeBaseUrl,
  resolveProviderRequestPolicyConfig,
  sanitizeConfiguredModelProviderRequest,
} from "../agents/provider-request-config.js";
import {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
} from "../agents/self-hosted-provider-defaults.js";
import { resolveVendorAlias } from "../agents/vendor-model-alias.js";
import {
  createConfiguredProviderModelResolver,
  resolveMergedModelProviderEntry,
} from "../config/model-provider-config.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { cancelUnreadResponseBody } from "../infra/http-body.js";
import {
  fetchWithSsrFGuard,
  withTrustedEnvProxyGuardedFetchMode,
} from "../infra/net/fetch-guard.js";
import { shouldUseEnvHttpProxyForUrl } from "../infra/net/proxy-env.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  readLiveModelChatCapability,
  resolveListedModelDefaults,
  readLiveModelMaxTokens,
  readOpenAICompatibleLiveModelId,
  selectLiveCatalogRows,
} from "../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { readParsedField } from "../utils/string-readers.js";
import { recordLiveServingContextLimit } from "./provider-catalog-expiry.js";
import type { ProviderCatalogContext, ProviderCatalogOutcome } from "./types.js";

const log = createSubsystemLogger("plugins/self-hosted-provider-discovery");

const SELF_HOSTED_DISCOVERY_JSON_MAX_BYTES = 16 * 1024 * 1024;
const SELF_HOSTED_RUNTIME_CONTEXT_MAX_MODELS = 200;
const SELF_HOSTED_RUNTIME_CONTEXT_CONCURRENCY = 8;

export function resolveSelfHostedModelReasoning(modelId: string): boolean {
  return resolveVendorModelFacts({ id: modelId })?.reasoning ?? false;
}

type OpenAICompatibleModelDiscoveryRow = {
  model: Record<string, unknown>;
  props?: Record<string, unknown>;
  peers?: Record<string, unknown>[];
  servingTokens?: number;
};

type OpenAICompatibleModelDiscoveryResult =
  | {
      kind: "success";
      health: "ready" | "loading" | "unknown";
      rows: OpenAICompatibleModelDiscoveryRow[];
      modelIds: string[];
      fetchedAt: number;
      matchedLocalListener?: true;
    }
  | { kind: "unreachable"; error: unknown }
  | { kind: "http-error"; path: string; status: number }
  | { kind: "invalid-response"; path: string; error: unknown };

type DiscoveryResponse =
  | { kind: "response"; ok: boolean; status: number; body?: unknown }
  | { kind: "unreachable"; error: unknown }
  | { kind: "invalid-response"; error: unknown };

const OPENAI_COMPAT_CONTEXT_WINDOW_FIELDS = [
  "context_length",
  "context_window",
  "context_size",
  "max_model_len",
] as const;

function readOpenAICompatibleContextWindow(model: Record<string, unknown>): number | undefined {
  return readParsedField(model, OPENAI_COMPAT_CONTEXT_WINDOW_FIELDS, readPositiveInteger);
}

function buildSelfHostedDiscoveryHeaders(params: {
  apiKey?: string;
  headers?: Record<string, string>;
}): Record<string, string> | undefined {
  const headers: Record<string, string> = {
    ...params.headers,
  };
  const hasAuthorization = Object.keys(headers).some(
    (name) => name.trim().toLowerCase() === "authorization",
  );
  const apiKey = normalizeOptionalString(params.apiKey);
  if (apiKey && !isNonSecretApiKeyMarker(apiKey) && !hasAuthorization) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

async function fetchSelfHostedDiscoveryJson(params: {
  url: string;
  requestPolicy: Awaited<ReturnType<typeof resolveDiscoveryRequestPolicy>>;
  acceptJson?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  beforeRequest?: () => void;
  readBody: boolean;
  label: string;
}): Promise<DiscoveryResponse> {
  let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
  try {
    const dispatcherPolicy = buildProviderRequestDispatcherPolicy(params.requestPolicy);
    const request = {
      url: params.url,
      init: {
        ...(params.requestPolicy.sameOriginOnly ? { mode: "same-origin" as const } : {}),
        headers: omitNullRequestHeaders(
          params.acceptJson
            ? { Accept: "application/json", ...params.requestPolicy.headers }
            : params.requestPolicy.headers,
        ),
      },
      capture: params.requestPolicy.capture,
      policy: resolveProviderTransportSsrFPolicy({ ...params.requestPolicy, url: params.url }),
      dispatcherPolicy,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      beforeRequest: params.beforeRequest,
      auditContext: "self-hosted-provider-discovery",
    };
    guarded = await fetchWithSsrFGuard(
      !dispatcherPolicy && shouldUseEnvHttpProxyForUrl(params.url)
        ? withTrustedEnvProxyGuardedFetchMode(request)
        : request,
    );
  } catch (error) {
    return { kind: "unreachable", error };
  }

  try {
    if (!params.readBody || !guarded.response.ok) {
      return {
        kind: "response",
        ok: guarded.response.ok,
        status: guarded.response.status,
      };
    }
    try {
      return {
        kind: "response",
        ok: true,
        status: guarded.response.status,
        body: await readProviderJsonResponse(guarded.response, `${params.label} discovery`, {
          maxBytes: SELF_HOSTED_DISCOVERY_JSON_MAX_BYTES,
        }),
      };
    } catch (error) {
      return { kind: "invalid-response", error };
    }
  } finally {
    await cancelUnreadResponseBody(guarded.response);
    await guarded.release();
  }
}

function readDiscoveryRows(body: unknown, rawResult: boolean | undefined) {
  const bodyRecord = asOptionalRecord(body);
  if (!Array.isArray(bodyRecord?.data)) {
    throw new Error("model list must contain data[]");
  }
  const models = bodyRecord.data.filter(isRecord);
  const modelIds = models
    .map((model) =>
      rawResult ? readOpenAICompatibleLiveModelId(model) : normalizeOptionalString(model.id),
    )
    .filter((id) => id !== undefined);
  // An empty listing can retire every model. Require an identifiable row
  // before treating nonempty data as a replacement, even if all are disabled.
  if (bodyRecord.data.length && !modelIds.length) {
    throw new Error("model list contains no model IDs");
  }
  return { models, modelIds };
}

function shouldProbeRuntimeProps(model: Record<string, unknown>): boolean {
  const status = asOptionalRecord(model.status)?.value;
  return status === undefined || status === "loaded" || status === "sleeping";
}

function resolveRuntimePropsUrl(params: { serverBaseUrl: string; modelId?: string }): string {
  const url = new URL(`${params.serverBaseUrl.replace(/\/+$/, "")}/props`);
  if (params.modelId) {
    url.searchParams.set("model", params.modelId);
    url.searchParams.set("autoload", "false");
  }
  return url.toString();
}

async function discoverOpenAICompatibleModelRows(
  params: OpenAICompatibleLocalModelsParams,
): Promise<OpenAICompatibleModelDiscoveryResult> {
  const inferenceBaseUrl = params.baseUrl.trim().replace(/\/+$/, "");
  const inferredServerBaseUrl = inferenceBaseUrl.replace(/\/v1$/u, "");
  const serverBaseUrl = (params.serverBaseUrl ?? inferredServerBaseUrl).replace(/\/+$/, "");
  const timeoutMs = params.timeoutMs ?? 5_000;
  if (params.localListenerArgument) {
    const { localListenerHasArgument } = await import("../infra/ports-inspect.js");
    if (
      !(await localListenerHasArgument(
        new URL(inferenceBaseUrl),
        params.localListenerArgument,
        params.signal,
      ))
    ) {
      return {
        kind: "unreachable",
        error: new Error("Local provider listener does not match the requested app"),
      };
    }
  }
  const requestPolicy = await resolveDiscoveryRequestPolicy(params, inferenceBaseUrl);
  const request = {
    ...params,
    requestPolicy,
    timeoutMs,
    acceptJson: params.modelsPathOrder === "server-first",
    readBody: true,
  };
  let health: "ready" | "loading" | "unknown" = "unknown";

  if (params.healthPath) {
    const path = params.healthPath;
    const healthResult = await fetchSelfHostedDiscoveryJson({
      ...request,
      url: `${serverBaseUrl}${path}`,
      acceptJson: true,
      readBody: false,
    });
    if (healthResult.kind === "unreachable") {
      return healthResult;
    }
    if (healthResult.kind === "invalid-response") {
      return { ...healthResult, path };
    }
    health =
      healthResult.status === 200 ? "ready" : healthResult.status === 503 ? "loading" : "unknown";
    if (![200, 404, 503].includes(healthResult.status)) {
      return { kind: "http-error", path, status: healthResult.status };
    }
  }

  const modelCandidates =
    params.modelsPathOrder === "server-first"
      ? [
          { path: "/models", url: `${serverBaseUrl}/models` },
          { path: "/v1/models", url: `${inferenceBaseUrl}/models` },
        ]
      : [{ path: "/v1/models", url: `${inferenceBaseUrl}/models` }];
  let modelList:
    | ({ kind: "success" } & ReturnType<typeof readDiscoveryRows>)
    | Exclude<OpenAICompatibleModelDiscoveryResult, { kind: "success" }>
    | undefined;
  for (const candidate of modelCandidates) {
    const result = await fetchSelfHostedDiscoveryJson({
      ...request,
      url: candidate.url,
    });
    if (result.kind === "unreachable") {
      return result;
    }
    if (result.kind === "invalid-response") {
      modelList = { ...result, path: candidate.path };
    } else if (!result.ok) {
      modelList = { kind: "http-error", path: candidate.path, status: result.status };
    } else {
      try {
        modelList = { kind: "success", ...readDiscoveryRows(result.body, params.rawResult) };
      } catch (error) {
        modelList = { kind: "invalid-response", path: candidate.path, error };
      }
    }
    if (
      modelList.kind === "success" ||
      (modelList.kind === "http-error" && modelList.status !== 404)
    ) {
      break;
    }
  }
  if (!modelList || modelList.kind !== "success") {
    return modelList ?? { kind: "unreachable", error: new Error("missing model response") };
  }
  const rawRows = modelList.models.map((model) => ({ model }));
  // Router listings may repeat one id for different tasks or loaded slots.
  // Keep the base raw-row contract for other self-hosted providers.
  const rows: OpenAICompatibleModelDiscoveryRow[] =
    params.rawResult && params.routerModelProps
      ? selectLiveCatalogRows(rawRows, {
          accept: (model) => {
            const status = asOptionalRecord(model.status)?.value;
            return (
              Boolean(normalizeOptionalString(model.id)) &&
              (model.object === undefined || model.object === "model") &&
              status !== "downloading" &&
              status !== "incomplete"
            );
          },
          prefer: (model) =>
            shouldProbeRuntimeProps(model) && asOptionalRecord(model.status)?.failed !== true,
        }).map(({ source, peers }) => ({ model: source.model, peers }))
      : rawRows;
  if (params.discoverRuntimeContext !== false) {
    const routerMode =
      params.routerModelProps &&
      rows.some(({ model }) => asOptionalRecord(model.status) !== undefined);
    const queryByModel = routerMode || (!params.routerModelProps && rows.length > 1);
    const probeRows = rows
      .filter(({ model }) => shouldProbeRuntimeProps(model))
      .slice(0, SELF_HOSTED_RUNTIME_CONTEXT_MAX_MODELS);
    const deadline = performance.now() + timeoutMs;
    await runTasksWithConcurrency({
      limit: SELF_HOSTED_RUNTIME_CONTEXT_CONCURRENCY,
      errorMode: "stop",
      throwOnError: true,
      tasks: probeRows.map((row) => async () => {
        const remainingMs = deadline - performance.now();
        if (remainingMs <= 0) {
          return;
        }
        const modelId = normalizeOptionalString(row.model.id);
        if (!modelId) {
          return;
        }
        const result = await fetchSelfHostedDiscoveryJson({
          ...request,
          url: resolveRuntimePropsUrl({
            serverBaseUrl,
            modelId: queryByModel ? modelId : undefined,
          }),
          timeoutMs: Math.min(params.propsTimeoutMs ?? timeoutMs, remainingMs),
          label: `${params.label} /props`,
        });
        const props =
          result.kind === "response" && result.ok ? asOptionalRecord(result.body) : undefined;
        if (props) {
          row.props = props;
        }
      }),
    });
  }

  return {
    kind: "success",
    health,
    rows,
    modelIds: modelList.modelIds,
    fetchedAt: Date.now(),
    ...(params.localListenerArgument ? { matchedLocalListener: true as const } : {}),
  };
}

type OpenAICompatibleLocalModelsParams = {
  baseUrl: string;
  configuredProvider?: {
    config: OpenClawConfig;
    id: string;
    catalogDeclaration?: ModelProviderConfig;
  };
  beforeRequest?: () => void;
  allowPrivateNetwork?: boolean;
  serverBaseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  label: string;
  healthPath?: string;
  modelsPathOrder?: "inference" | "server-first";
  routerModelProps?: boolean;
  localListenerArgument?: { flag: string; value: string };
  contextWindow?: number;
  discoverRuntimeContext?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  propsTimeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  rawResult?: boolean;
  onDiscoveryResult?: (result: OpenAICompatibleModelDiscoveryResult) => void;
  captureServingLimits?: boolean;
};

async function resolveDiscoveryRequestPolicy(
  params: OpenAICompatibleLocalModelsParams,
  baseUrl: string,
) {
  const configured = params.configuredProvider;
  const source =
    configured?.catalogDeclaration ?? configured?.config.models?.providers?.[configured.id];
  let provider: ModelProviderConfig | undefined;
  if (configured && source && (source.headers || source.request)) {
    provider = structuredClone({
      baseUrl,
      models: [],
      headers: source.headers,
      request: source.request,
    });
    const projection: OpenClawConfig = { models: { providers: { [configured.id]: provider } } };
    const [
      { collectCoreConfigAssignments },
      { createResolverContext },
      { resolveAndApplySecretAssignments },
    ] = await Promise.all([
      import("../secrets/runtime-config-collectors-core.js"),
      import("../secrets/runtime-shared.js"),
      import("../secrets/runtime-owner-assignments.js"),
    ]);
    const context = createResolverContext({
      sourceConfig: configured.config,
      env: params.env ?? process.env,
    });
    collectCoreConfigAssignments({
      config: projection,
      defaults: configured.config.secrets?.defaults,
      context,
    });
    await resolveAndApplySecretAssignments({
      assignments: context.assignments,
      context,
      options: { config: configured.config, env: context.env, cache: context.cache },
    });
  }
  const request = sanitizeConfiguredModelProviderRequest(
    provider
      ? {
          ...provider.request,
          headers: { ...provider.headers, ...provider.request?.headers },
        }
      : undefined,
  );
  const resolved = resolveProviderRequestPolicyConfig({
    provider: configured?.id,
    baseUrl,
    allowPrivateNetwork: params.allowPrivateNetwork,
    providerHeaders: buildSelfHostedDiscoveryHeaders(params),
    request,
  });
  return {
    ...resolved,
    sameOriginOnly: Boolean(configured?.catalogDeclaration && request),
    capture:
      request && resolved.headers
        ? { sensitiveRequestHeaderNames: Object.keys(resolved.headers) }
        : undefined,
  };
}

export function discoverOpenAICompatibleLocalModels(
  params: OpenAICompatibleLocalModelsParams & { rawResult: true },
): Promise<OpenAICompatibleModelDiscoveryResult>;
export function discoverOpenAICompatibleLocalModels(
  params: OpenAICompatibleLocalModelsParams & { rawResult?: false },
): Promise<ModelDefinitionConfig[]>;
export async function discoverOpenAICompatibleLocalModels(
  params: OpenAICompatibleLocalModelsParams,
): Promise<ModelDefinitionConfig[] | OpenAICompatibleModelDiscoveryResult> {
  const env = params.env ?? process.env;
  if (!params.rawResult && (env.VITEST || env.NODE_ENV === "test")) {
    return [];
  }

  const result = await discoverOpenAICompatibleModelRows({
    ...params,
    discoverRuntimeContext:
      params.contextWindow === undefined && params.discoverRuntimeContext !== false,
    propsTimeoutMs: params.propsTimeoutMs ?? 2_500,
  });
  params.onDiscoveryResult?.(result);
  if (result.kind === "success" && (!params.rawResult || params.captureServingLimits)) {
    for (const row of result.rows) {
      const id = normalizeOptionalString(row.model.id);
      const tokens =
        "servingTokens" in row ? row.servingTokens : asPositiveSafeInteger(row.model.max_model_len);
      if (id && tokens !== undefined) {
        recordLiveServingContextLimit({
          id,
          api: "openai-completions",
          baseUrl: params.baseUrl,
          tokens,
          observedAt: result.fetchedAt,
        });
      }
    }
  }
  if (params.rawResult) {
    return result;
  }
  if (result.kind !== "success") {
    if (result.kind === "invalid-response") {
      log.warn(`${params.label} discovery: malformed JSON response: ${String(result.error)}`);
    } else {
      const detail = result.kind === "http-error" ? result.status : String(result.error);
      log.warn(`Failed to discover ${params.label} models: ${detail}`);
    }
    return [];
  }
  if (result.rows.length === 0) {
    log.warn(`No ${params.label} models found on local instance`);
    return [];
  }

  const topLevelContextByModelId = new Map<string, number>();
  for (const { model } of result.rows) {
    const modelId = normalizeOptionalString(model.id);
    const contextWindow = readOpenAICompatibleContextWindow(model);
    if (modelId && contextWindow !== undefined) {
      topLevelContextByModelId.set(modelId, contextWindow);
    }
  }

  const configured = params.configuredProvider;
  const savedModel =
    configured &&
    createConfiguredProviderModelResolver(
      configured.catalogDeclaration ?? configured.config.models?.providers?.[configured.id],
      configured.id,
    );
  return result.rows.flatMap(({ model, props }) => {
    const modelId = normalizeOptionalString(model.id);
    if (!modelId) {
      return [];
    }
    const servingTokens = asPositiveSafeInteger(model.max_model_len);
    const nonChat =
      resolveVendorAlias(modelId) &&
      (asOptionalRecord(model.inference)?.chat === false ||
        readLiveModelChatCapability(model) === false);
    const meta = asOptionalRecord(model.meta);
    const parentId = normalizeOptionalString(model.parent);
    const parentContextWindow =
      parentId && parentId !== modelId ? topLevelContextByModelId.get(parentId) : undefined;
    const generationSettings = asOptionalRecord(props?.default_generation_settings);
    const runtimeContextTokens =
      readPositiveInteger(generationSettings?.n_ctx) ?? readPositiveInteger(props?.n_ctx);
    const parameterCount = asPositiveSafeInteger(model.parameterCount);
    const contextWindow =
      params.contextWindow ??
      readPositiveInteger(meta?.n_ctx_train) ??
      readOpenAICompatibleContextWindow(model) ??
      parentContextWindow ??
      SELF_HOSTED_DEFAULT_CONTEXT_WINDOW;
    const defaults = nonChat ? undefined : resolveListedModelDefaults(modelId, model);
    const saved = defaults && savedModel?.(modelId);
    const optedOut =
      saved?.reasoning === false &&
      normalizeBaseUrl(saved.baseUrl, params.baseUrl) === normalizeBaseUrl(params.baseUrl);
    const reasoning =
      !nonChat && !optedOut && (defaults?.reasoning ?? resolveSelfHostedModelReasoning(modelId));
    const modelConfig: ModelDefinitionConfig = {
      id: modelId,
      name:
        normalizeOptionalString(model.display_name) ??
        normalizeOptionalString(model.displayName) ??
        normalizeOptionalString(model.name) ??
        modelId,
      ...(parameterCount !== undefined ? { parameterCount } : {}),
      reasoning,
      ...(defaults && reasoning
        ? {
            thinkingLevelMap: defaults.thinkingLevelMap,
            compat: { ...defaults.compat, thinkingRequired: true },
          }
        : {}),
      ...(nonChat ? { inference: { chat: false } } : {}),
      input: defaults?.input ?? ["text"],
      cost: SELF_HOSTED_DEFAULT_COST,
      contextWindow,
      maxTokens:
        params.maxTokens ??
        Math.min(
          defaults ? (readLiveModelMaxTokens(model) ?? Infinity) : Infinity,
          resolveDefaultModelMaxTokens(
            Math.min(
              contextWindow,
              runtimeContextTokens ?? contextWindow,
              servingTokens ?? contextWindow,
            ),
          ),
        ),
      ...(runtimeContextTokens ? { contextTokens: runtimeContextTokens } : {}),
    };
    return [modelConfig];
  });
}

export type SelfHostedModelListingStatus = "ready" | "failed";

export async function discoverOpenAICompatibleSelfHostedProvider<
  T extends Record<string, unknown>,
>(params: {
  ctx: ProviderCatalogContext;
  providerId: string;
  buildProvider: (params: {
    apiKey?: string;
    baseUrl?: string;
    configuredEntry?: ReturnType<typeof resolveMergedModelProviderEntry>;
  }) => Promise<T>;
  listing?: () => SelfHostedModelListingStatus | undefined;
}): Promise<{ provider: T & { apiKey: string }; outcomes?: ProviderCatalogOutcome[] } | null> {
  const configuredEntry = resolveMergedModelProviderEntry(params.ctx.config, params.providerId);
  const configuredBaseUrl = normalizeOptionalString(configuredEntry?.providerConfig.baseUrl);
  if (configuredEntry) {
    const visibility = parseConfiguredModelVisibilityEntries({ cfg: params.ctx.config });
    if (!visibility.providerWildcards.has(normalizeProviderId(params.providerId))) {
      return null;
    }
  }
  const { apiKey, discoveryApiKey } = params.ctx.resolveProviderApiKey(params.providerId);
  if (!apiKey) {
    return null;
  }
  const built = await params.buildProvider({
    apiKey: discoveryApiKey,
    ...(configuredEntry ? { configuredEntry } : {}),
    ...(configuredBaseUrl ? { baseUrl: configuredBaseUrl } : {}),
  });
  const listing = params.listing?.();
  return {
    provider: { ...built, apiKey },
    ...(listing
      ? {
          outcomes: [
            {
              provider: params.providerId,
              status: listing === "ready" ? "ready" : "unavailable",
            } satisfies ProviderCatalogOutcome,
          ],
        }
      : {}),
  };
}

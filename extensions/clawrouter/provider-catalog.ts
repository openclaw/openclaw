import { ModelInferenceCapabilitiesSchema } from "openclaw/plugin-sdk/decisions";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import {
  getCachedLiveProviderModelRows,
  LiveModelCatalogHttpError,
  loadBundledModelIdentityFactsResolver,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  MISTRAL_MODEL_TRANSPORT_PATCH,
  XAI_TOOL_MODEL_COMPAT,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  asFiniteNumberInRange,
  asOptionalRecord,
  asPositiveSafeInteger,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeClawRouterRootUrl } from "./base-url.js";
import {
  readClawRouterCapabilityOffers,
  type ClawRouterCapabilityOffer,
} from "./capability-offers.js";
import { converseBaseUrl, selectConverseOffer } from "./converse-offer.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { selectOpenCodeProxyOffer } from "./opencode-offer.js";
import { CLAWROUTER_ROUTE_METADATA_KEY as ROUTE_METADATA_KEY } from "./provider-policy-api.js";

export const decisionCapabilities = ModelInferenceCapabilitiesSchema.parse(
  manifest.modelCatalog.providers.clawrouter.models.find(
    (model) => model.id === "openai/gpt-6-luna",
  )?.inference,
);

const PROVIDER_ID = "clawrouter";
export const CLAWROUTER_CATALOG_UNAVAILABLE_CODE = "clawrouter_catalog_unavailable";
export const CLAWROUTER_MODEL_NOT_OFFERED_CODE = "clawrouter_model_not_offered";
export const CLAWROUTER_POOL_UNAVAILABLE_CODE = "upstream_grant_pool_unavailable";

export class ClawRouterCatalogRefusal extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export function isClawRouterCatalogRefusal(error: unknown): boolean {
  return (
    error instanceof ClawRouterCatalogRefusal ||
    (error instanceof LiveModelCatalogHttpError && (error.status === 401 || error.status === 403))
  );
}

const CATALOG_CACHE_TTL_MS = 60 * 60_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 32_768;
const DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export const CLAWROUTER_REASONING_EFFORT_LEVELS = [
  ["none", "off"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
] as const;
type CatalogReasoningEffort = (typeof CLAWROUTER_REASONING_EFFORT_LEVELS)[number][0];

type CatalogRoute = {
  endpoint?: string;
  path: string;
  requestFormat: string;
  methods: string[];
};

type CatalogProvider = {
  id: string;
  displayName: string;
  openaiCompatible: boolean;
  nativeBaseUrl: string;
  routes: CatalogRoute[];
  models: unknown[];
  hostedWebSearchModels: Set<string>;
  httpOffers: ClawRouterCapabilityOffer[];
  offersDeclared: boolean;
  declaration: Record<string, unknown>;
  uniqueProvider: boolean;
};

type RouteMetadata = {
  api: NonNullable<ModelDefinitionConfig["api"]>;
  baseUrl: string;
  upstreamModel?: string;
  serviceTiers?: string[];
  permittedServiceTiers?: string[];
  hostedWebSearch?: true;
  openCode?: ReturnType<typeof selectOpenCodeProxyOffer>;
};

export function normalizeClawRouterReasoningEfforts(
  value: unknown,
): CatalogReasoningEffort[] | undefined {
  if (!Array.isArray(value) || value.length > CLAWROUTER_REASONING_EFFORT_LEVELS.length) {
    return undefined;
  }
  const advertised = new Set(value);
  const efforts = CLAWROUTER_REASONING_EFFORT_LEVELS.filter(([effort]) =>
    advertised.has(effort),
  ).map(([effort]) => effort);
  return efforts.length > 0 ? efforts : undefined;
}

function readCatalogRows(body: unknown, baseUrl: string): readonly unknown[] {
  const catalog = asOptionalRecord(body);
  const providers = catalog?.providers;
  if (!Array.isArray(providers)) {
    throw new Error("ClawRouter catalog response must contain providers[]");
  }
  const offers =
    catalog?.version === "clawrouter.client-catalog.v1"
      ? readClawRouterCapabilityOffers(body, baseUrl)
      : [];
  return providers.map((provider) => {
    const id = normalizeOptionalString(asOptionalRecord(provider)?.id);
    return {
      provider,
      offersDeclared: Object.hasOwn(asOptionalRecord(provider) ?? {}, "offers"),
      uniqueProvider:
        providers.filter((value) => normalizeOptionalString(asOptionalRecord(value)?.id) === id)
          .length === 1,
      httpOffers: offers.filter((offer) => offer.providerId === id),
    };
  });
}

function parseCatalogRoute(value: unknown): CatalogRoute | undefined {
  const row = asOptionalRecord(value);
  const path = normalizeOptionalString(row?.path);
  const requestFormat = normalizeOptionalString(row?.requestFormat);
  if (!path || !requestFormat) {
    return undefined;
  }
  return {
    endpoint: normalizeOptionalString(row?.endpoint),
    path,
    requestFormat,
    methods: normalizeTrimmedStringList(row?.methods).map((method) => method.toUpperCase()),
  };
}

function parseCatalogInput(
  value: unknown,
  endpointSpecific = false,
): ModelDefinitionConfig["input"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 5 ||
    !value.every((modality) => ["text", "image", "audio", "video", "json"].includes(modality))
  ) {
    return ["text"];
  }
  const input = value.filter(
    (modality): modality is "text" | "image" | "audio" =>
      modality === "text" || modality === "image" || (endpointSpecific && modality === "audio"),
  );
  return input.length > 0 ? input : ["text"];
}

function admitsHostedWebSearch(admission: Record<string, unknown> | undefined): boolean {
  return (
    admission?.version === "clawrouter.hosted-tool-admission.v1" &&
    admission.web_search === "admitted"
  );
}

function parseCatalogProvider(value: unknown): CatalogProvider | undefined {
  // SAFETY: readCatalogRows constructs every cached row with its parsed HTTP-offer array.
  const envelope = value as {
    provider: unknown;
    httpOffers: ClawRouterCapabilityOffer[];
    offersDeclared: boolean;
    uniqueProvider: boolean;
  };
  const row = asOptionalRecord(envelope.provider);
  const id = normalizeOptionalString(row?.id);
  const nativeBaseUrl = normalizeOptionalString(row?.nativeBaseUrl);
  const isFusion = id === "clawrouter" && nativeBaseUrl === "/v1" && row?.openaiCompatible === true;
  if (!row || !id || !nativeBaseUrl || (!nativeBaseUrl.startsWith("/v1/native/") && !isFusion)) {
    return undefined;
  }
  const models = Array.isArray(row?.models) ? row.models : [];
  const fusionGranted =
    isFusion &&
    row?.allowed === true &&
    row.executable === true &&
    Array.isArray(row.offers) &&
    row.offers.some((offerValue) => {
      const offer = asOptionalRecord(offerValue);
      return (
        offer?.modelId === "clawrouter/fusion" &&
        offer.endpoint === "chat_completions" &&
        offer.transport === "http" &&
        offer.routeKind === "unified" &&
        offer.route === "/v1/chat/completions" &&
        offer.eligible === true
      );
    });
  return {
    id,
    displayName: normalizeOptionalString(row?.displayName) ?? id,
    openaiCompatible: row?.openaiCompatible === true,
    nativeBaseUrl,
    httpOffers: envelope.httpOffers,
    offersDeclared: envelope.offersDeclared,
    declaration: row,
    uniqueProvider: envelope.uniqueProvider,
    routes: Array.isArray(row?.routes)
      ? row.routes.map(parseCatalogRoute).filter((route): route is CatalogRoute => Boolean(route))
      : [],
    models: isFusion
      ? models.filter((modelValue) => {
          const model = asOptionalRecord(modelValue);
          return (
            fusionGranted &&
            model?.id === "clawrouter/fusion" &&
            model.upstream === "clawrouter/fusion" &&
            Array.isArray(model.capabilities) &&
            model.capabilities.length === 1 &&
            model.capabilities[0] === "llm.chat"
          );
        })
      : models,
    hostedWebSearchModels: new Set(
      (Array.isArray(row?.offers) ? row.offers : []).flatMap((offerValue) => {
        const offer = asOptionalRecord(offerValue);
        const admission = asOptionalRecord(offer?.hostedToolAdmission);
        return offer?.endpoint === "responses" &&
          offer.transport === "http" &&
          offer.routeKind === "unified" &&
          offer.route === "/v1/responses" &&
          offer.eligible === true &&
          typeof offer.modelId === "string" &&
          admitsHostedWebSearch(admission)
          ? [offer.modelId]
          : [];
      }),
    ),
  };
}

type ResolveNativeModelFacts = Awaited<ReturnType<typeof loadBundledModelIdentityFactsResolver>>;

const NATIVE_MODEL_FACT_PROVIDERS = new Set(["openai", "anthropic", "cohere"]);
const BUNDLED_CATALOG_PROVIDER_IDS = new Map([["google-gemini", "google"]]);

function microsPerMillionToCost(value: number | undefined): number {
  return value === undefined ? 0 : value / 1_000_000;
}

function cacheWritePrice(pricing: Record<string, unknown>, openAIResponses: boolean) {
  const durationRate =
    asFiniteNumberInRange(pricing.cacheWrite5mInputMicrosPerMillion, { min: 0 }) ??
    asFiniteNumberInRange(pricing.cacheWrite1hInputMicrosPerMillion, { min: 0 });
  if (durationRate !== undefined) {
    return durationRate;
  }
  const rate = asFiniteNumberInRange(pricing.cacheWriteInputMicrosPerMillion, { min: 0 });
  const input = asFiniteNumberInRange(pricing.inputMicrosPerMillion, { min: 0 });
  const includesLongTtlPremium =
    openAIResponses &&
    pricing.settlementBasis === "published_upper_bound" &&
    input !== undefined &&
    rate !== undefined &&
    rate === input * 2.5;
  return includesLongTtlPremium ? rate / 2 : rate;
}

function buildRoutedModel(
  rootUrl: string,
  provider: CatalogProvider,
  value: unknown,
  resolveNativeModelFacts: ResolveNativeModelFacts,
): ModelDefinitionConfig | undefined {
  const row = asOptionalRecord(value);
  const id = normalizeOptionalString(row?.id);
  const upstream = normalizeOptionalString(row?.upstream);
  if (!id || !upstream) {
    return undefined;
  }
  const capabilities = normalizeTrimmedStringList(row?.capabilities);
  const supportedReasoningEfforts = normalizeClawRouterReasoningEfforts(
    row?.supportedReasoningEfforts,
  );
  const pricing = asOptionalRecord(row?.pricing);
  const native = asOptionalRecord(row?.nativeCapabilities);
  let hostedWebSearchAdmitted = false;
  let api: NonNullable<ModelDefinitionConfig["api"]>;
  let baseUrl: string;
  let upstreamModel: string | undefined;
  let endpoint: string | undefined;
  const isOpenCode = provider.id === "opencode" || provider.id === "opencode-go";
  const openCode = isOpenCode
    ? selectOpenCodeProxyOffer(provider.id, id, upstream, capabilities, provider.httpOffers)
    : undefined;
  if (isOpenCode && !openCode) {
    return undefined;
  }

  if (
    provider.id === "xai" &&
    capabilities.includes("llm.responses") &&
    !provider.httpOffers.some(
      (offer) =>
        offer.routeKind === "unified" &&
        offer.model?.id === id &&
        offer.requestFormat === "openai.responses" &&
        offer.responseFormat === "openai.responses" &&
        offer.methods.includes("POST"),
    )
  ) {
    return undefined;
  }

  const cohereChat =
    provider.id === "cohere" && capabilities.includes("llm.chat")
      ? provider.httpOffers.find(
          (offer) =>
            offer.routeKind === "native" &&
            offer.model?.id === id &&
            offer.requestFormat === "openai.chat_completions" &&
            offer.responseFormat === "openai.chat_completions" &&
            offer.methods.includes("POST") &&
            offer.url.endsWith("/chat/completions"),
        )
      : undefined;
  if (openCode) {
    api = openCode.api;
    endpoint = openCode.endpoint;
    baseUrl = openCode.baseUrl;
    upstreamModel = openCode.routeKind === "native" ? upstream : undefined;
  } else if (provider.id === "aws-bedrock") {
    const converse = selectConverseOffer(provider.httpOffers, id, upstream);
    if (!converse) {
      return undefined;
    }
    api = "bedrock-converse-stream";
    endpoint = converse.endpoint;
    baseUrl = converseBaseUrl(converse);
    upstreamModel = upstream;
  } else if (
    provider.id === "vercel-ai-gateway" &&
    id === "vercel-ai-gateway/anthropic/claude-sonnet-4.6"
  ) {
    const messages =
      upstream === "anthropic/claude-sonnet-4.6" &&
      capabilities.includes("llm.messages") &&
      provider.httpOffers.find(
        (offer) =>
          offer.routeKind === "native" &&
          offer.endpoint === "messages" &&
          offer.model?.id === id &&
          offer.model.upstream === upstream &&
          offer.requestFormat === "anthropic.messages" &&
          offer.responseFormat === "anthropic.messages" &&
          offer.methods.includes("POST") &&
          offer.url === `${rootUrl}/v1/native/vercel-ai-gateway/v1/messages`,
      );
    if (!messages) {
      return undefined;
    }
    api = "anthropic-messages";
    endpoint = messages.endpoint;
    baseUrl = messages.url.slice(0, -"/v1/messages".length);
    upstreamModel = upstream;
  } else if (cohereChat) {
    api = "openai-completions";
    endpoint = cohereChat.endpoint;
    baseUrl = cohereChat.url.slice(0, -"/chat/completions".length);
    upstreamModel = upstream;
  } else if (provider.id === "cohere") {
    return undefined;
  } else if (provider.openaiCompatible && capabilities.includes("llm.responses")) {
    api = "openai-responses";
    endpoint = "responses";
    baseUrl = `${rootUrl}/v1`;
    hostedWebSearchAdmitted = provider.id === "openai" && provider.hostedWebSearchModels.has(id);
  } else if (provider.openaiCompatible && capabilities.includes("llm.chat")) {
    api = "openai-completions";
    endpoint = "chat_completions";
    baseUrl = `${rootUrl}/v1`;
  } else if (
    capabilities.includes("llm.messages") &&
    provider.routes.some(
      (route) => route.methods.includes("POST") && route.requestFormat === "anthropic.messages",
    )
  ) {
    api = "anthropic-messages";
    if (
      (Object.hasOwn(provider.declaration, "allowed") && provider.declaration.allowed !== true) ||
      (Object.hasOwn(provider.declaration, "executable") &&
        provider.declaration.executable !== true) ||
      !provider.uniqueProvider
    ) {
      return undefined;
    }
    if (provider.offersDeclared) {
      const candidates = provider.httpOffers.filter(
        (offer) =>
          offer.providerId === provider.id &&
          offer.routeKind === "native" &&
          offer.model?.id === id &&
          offer.model.upstream === upstream &&
          offer.requestFormat === "anthropic.messages" &&
          offer.responseFormat === "anthropic.messages" &&
          offer.methods.includes("POST") &&
          offer.url.endsWith("/v1/messages"),
      );
      const messages = candidates[0];
      if (
        candidates.length !== 1 ||
        !messages ||
        provider.models.filter(
          (model) => normalizeOptionalString(asOptionalRecord(model)?.id) === id,
        ).length !== 1 ||
        !Array.isArray(provider.declaration.routes) ||
        provider.declaration.routes.filter(
          (route) => asOptionalRecord(route)?.endpoint === messages.endpoint,
        ).length !== 1 ||
        !Array.isArray(provider.declaration.offers) ||
        provider.declaration.offers.filter((offerValue) => {
          const offer = asOptionalRecord(offerValue);
          return (
            offer?.modelId === id &&
            offer.endpoint === messages.endpoint &&
            offer.routeKind === "native"
          );
        }).length !== 1
      ) {
        return undefined;
      }
      endpoint = messages.endpoint;
      baseUrl = messages.url.slice(0, -"/v1/messages".length);
      hostedWebSearchAdmitted =
        provider.id === "anthropic" &&
        endpoint === "messages" &&
        messages.url === `${rootUrl}/v1/native/anthropic/v1/messages` &&
        admitsHostedWebSearch(messages.hostedToolAdmission);
    } else {
      const legacyRoute = provider.routes.find(
        (route) =>
          route.methods.includes("POST") &&
          route.requestFormat === "anthropic.messages" &&
          route.path.endsWith("/v1/messages"),
      );
      if (!legacyRoute) {
        return undefined;
      }
      endpoint = legacyRoute.endpoint;
      baseUrl = `${rootUrl}${provider.nativeBaseUrl}`;
    }
    upstreamModel = upstream;
  } else {
    const googleRoute =
      capabilities.includes("llm.stream") &&
      provider.routes.find(
        (route) =>
          route.methods.includes("POST") &&
          route.requestFormat === "google.generate_content" &&
          route.path.includes(":streamGenerateContent"),
      );
    const modelPathIndex = googleRoute ? googleRoute.path.indexOf("/models/${model}") : -1;
    if (!googleRoute || modelPathIndex <= 0) {
      return undefined;
    }
    api = "google-generative-ai";
    endpoint = googleRoute.endpoint;
    baseUrl = `${rootUrl}${provider.nativeBaseUrl}${googleRoute.path.slice(0, modelPathIndex)}`;
    upstreamModel = upstream;
  }

  const endpointFacts =
    native?.version === "clawrouter.native-capabilities.v1" && endpoint
      ? asOptionalRecord(asOptionalRecord(native.endpoints)?.[endpoint])
      : undefined;
  const hostedWebSearch =
    hostedWebSearchAdmitted &&
    Array.isArray(endpointFacts?.hostedTools) &&
    endpointFacts.hostedTools.every((tool) => typeof tool === "string") &&
    endpointFacts.hostedTools.includes("web_search");
  const endpointMaxTokens = asPositiveSafeInteger(endpointFacts?.maxOutputTokens);
  const pricingMaxTokens = asPositiveSafeInteger(pricing?.defaultMaxOutputTokens);

  const providerPrefix = `${provider.id}/`;
  const modelLabel = id.startsWith(providerPrefix) ? id.slice(providerPrefix.length) : id;
  let thinkingLevelMap: ModelDefinitionConfig["thinkingLevelMap"];
  let thinkingLevels: string[] | undefined;
  if (supportedReasoningEfforts) {
    thinkingLevelMap = {};
    const supported = new Set(supportedReasoningEfforts);
    for (const [effort, level] of CLAWROUTER_REASONING_EFFORT_LEVELS) {
      thinkingLevelMap[level] = supported.has(effort) ? effort : null;
    }
    if (
      provider.id === "openai" &&
      api === "openai-responses" &&
      asOptionalRecord(asOptionalRecord(row?.requestParameters)?.responses)
        ?.persistentReasoningDeadline === "24h"
    ) {
      thinkingLevels = Object.entries(thinkingLevelMap).flatMap(([level, effort]) =>
        effort ? [level] : [],
      );
      thinkingLevels.push("persistent");
    }
  }
  const responsesOffer =
    provider.id === "openai" && api === "openai-responses"
      ? provider.httpOffers.find(
          (offer) =>
            offer.model?.id === id &&
            offer.routeKind === "unified" &&
            offer.endpoint === endpoint &&
            offer.requestFormat === "openai.responses" &&
            offer.methods.includes("POST"),
        )
      : undefined;
  const permittedTiers = responsesOffer?.permittedServiceTiers;
  const platformOnly =
    responsesOffer?.productIds?.length === 1 && responsesOffer.productIds[0] === "platform-api";
  const serviceTiers = Array.isArray(pricing?.serviceTiers)
    ? normalizeTrimmedStringList(pricing.serviceTiers.map((tier) => asOptionalRecord(tier)?.id))
    : undefined;
  const identityFacts = resolveNativeModelFacts({
    provider: BUNDLED_CATALOG_PROVIDER_IDS.get(provider.id) ?? provider.id,
    api,
    modelId: upstream,
  });
  const nativeFacts = NATIVE_MODEL_FACT_PROVIDERS.has(provider.id) ? identityFacts : undefined;
  const supportsPromptCache =
    provider.id === "openai" &&
    api === "openai-responses" &&
    id === `openai/${upstream}` &&
    upstream.startsWith("gpt-") &&
    rootUrl === normalizeClawRouterRootUrl(undefined);
  const compat = {
    ...(supportsPromptCache
      ? { supportsPromptCacheKey: true, supportsLongCacheRetention: platformOnly }
      : {}),
    ...nativeFacts?.compat,
    ...(thinkingLevels ? { thinkingLevels } : {}),
    ...(provider.id === "mistral" && api === "openai-completions"
      ? { ...MISTRAL_MODEL_TRANSPORT_PATCH, supportsReasoningEffort: false }
      : {}),
    ...(provider.id === "xai"
      ? { ...XAI_TOOL_MODEL_COMPAT, supportsReasoningEffort: Boolean(supportedReasoningEfforts) }
      : {}),
    ...(supportedReasoningEfforts
      ? { supportsReasoningEffort: true, supportedReasoningEfforts }
      : {}),
  };

  return {
    id,
    name: normalizeOptionalString(row?.displayName) ?? `${provider.displayName} · ${modelLabel}`,
    api,
    baseUrl,
    inference: {
      ...(provider.id === "openai" && id === "openai/gpt-6-luna" && api === "openai-responses"
        ? decisionCapabilities
        : {}),
      chat: true,
    },
    reasoning: supportedReasoningEfforts !== undefined || identityFacts?.reasoning === true,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(Object.keys(compat).length > 0 ? { compat } : {}),
    ...(nativeFacts?.mediaInput ? { mediaInput: nativeFacts.mediaInput } : {}),
    ...(identityFacts?.family ? { family: identityFacts.family } : {}),
    input: parseCatalogInput(endpointFacts?.input, true) ??
      parseCatalogInput(row?.input) ??
      identityFacts?.input ?? ["text"],
    cost: pricing
      ? {
          input: microsPerMillionToCost(
            asFiniteNumberInRange(pricing.inputMicrosPerMillion, { min: 0 }),
          ),
          output: microsPerMillionToCost(
            asFiniteNumberInRange(pricing.outputMicrosPerMillion, { min: 0 }),
          ),
          cacheRead: microsPerMillionToCost(
            asFiniteNumberInRange(pricing.cachedInputMicrosPerMillion, { min: 0 }),
          ),
          cacheWrite: microsPerMillionToCost(
            cacheWritePrice(pricing, provider.id === "openai" && api === "openai-responses"),
          ),
        }
      : DEFAULT_COST,
    contextWindow:
      asPositiveSafeInteger(endpointFacts?.contextWindow) ??
      asPositiveSafeInteger(pricing?.maxInputTokens) ??
      DEFAULT_CONTEXT_WINDOW,
    ...(asPositiveSafeInteger(endpointFacts?.contextTokens)
      ? { contextTokens: asPositiveSafeInteger(endpointFacts?.contextTokens) }
      : {}),
    maxTokens:
      endpointMaxTokens && pricingMaxTokens
        ? Math.min(endpointMaxTokens, pricingMaxTokens)
        : (endpointMaxTokens ?? pricingMaxTokens ?? DEFAULT_MAX_TOKENS),
    params: {
      ...(supportsPromptCache ? { openaiPromptCacheModel: upstream } : {}),
      ...(thinkingLevels ? { persistentReasoning: { api, baseUrl, deadline: "24h" } } : {}),
      [ROUTE_METADATA_KEY]: {
        api,
        baseUrl,
        ...(openCode ? { openCode } : {}),
        ...(upstreamModel ? { upstreamModel } : {}),
        ...(hostedWebSearch ? { hostedWebSearch: true } : {}),
        ...(permittedTiers ? { permittedServiceTiers: permittedTiers } : {}),
        ...(provider.id === "openai" && api === "openai-responses" && serviceTiers?.length
          ? { serviceTiers }
          : {}),
      } satisfies RouteMetadata,
    },
  };
}

export async function buildClawRouterProviderConfig(params: {
  apiKey: string;
  discoveryApiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  requestedModelId?: string;
  requestedModelApi?: ProviderRuntimeModel["api"];
}): Promise<ModelProviderConfig & { api: "openai-responses"; baseUrl: string }> {
  const rootUrl = normalizeClawRouterRootUrl(params.baseUrl);
  const rows = await getCachedLiveProviderModelRows({
    providerId: PROVIDER_ID,
    endpoint: `${rootUrl}/v1/catalog`,
    apiKey: params.apiKey,
    discoveryApiKey: params.discoveryApiKey,
    signal: params.signal,
    timeoutMs: params.timeoutMs,
    readRows: (body) => readCatalogRows(body, `${rootUrl}/v1`),
    ttlMs: CATALOG_CACHE_TTL_MS,
    auditContext: "clawrouter-model-discovery",
  });
  const providers = rows
    .map(parseCatalogProvider)
    .filter((provider): provider is CatalogProvider => Boolean(provider));
  const apiKey = params.apiKey;
  const resolveNativeModelFacts = await loadBundledModelIdentityFactsResolver();
  const models = new Map<string, ModelDefinitionConfig>();
  for (const provider of providers) {
    for (const model of provider.models) {
      const routed = buildRoutedModel(rootUrl, provider, model, resolveNativeModelFacts);
      if (!routed || models.has(routed.id)) {
        continue;
      }
      models.set(routed.id, routed);
    }
  }
  const requestedModelId = params.requestedModelId;
  if (
    requestedModelId &&
    !models.has(requestedModelId) &&
    (requestedModelId.startsWith("anthropic/") ||
      params.requestedModelApi === "anthropic-messages" ||
      rows.some((value) => {
        const provider = asOptionalRecord(asOptionalRecord(value)?.provider);
        if (!provider) {
          return false;
        }
        const declaredModels = Array.isArray(provider.models) ? provider.models : [];
        const routes = Array.isArray(provider.routes) ? provider.routes : [];
        return (
          (requestedModelId.startsWith(`${normalizeOptionalString(provider.id)}/`) ||
            declaredModels.some((model) => asOptionalRecord(model)?.id === requestedModelId)) &&
          (routes.some(
            (route) => asOptionalRecord(route)?.requestFormat === "anthropic.messages",
          ) ||
            declaredModels.some((model) => {
              const row = asOptionalRecord(model);
              return (
                row?.id === requestedModelId &&
                normalizeTrimmedStringList(row.capabilities).includes("llm.messages")
              );
            }))
        );
      }))
  ) {
    const poolUnavailable = providers.some(
      ({ id, declaration, uniqueProvider, models: declaredModels }) =>
        uniqueProvider &&
        declaration.allowed === true &&
        (requestedModelId.startsWith(`${id}/`) ||
          declaredModels.some((row) => asOptionalRecord(row)?.id === requestedModelId)) &&
        Array.isArray(declaration.offers) &&
        declaration.offers.some((value) => {
          const offer = asOptionalRecord(value);
          return (
            offer?.modelId === requestedModelId &&
            offer.endpoint === "messages" &&
            offer.transport === "http" &&
            offer.eligible === false &&
            offer.reasonCode === CLAWROUTER_POOL_UNAVAILABLE_CODE
          );
        }),
    );
    if (poolUnavailable) {
      throw new ClawRouterCatalogRefusal(
        `ClawRouter cannot serve ${requestedModelId} right now: its upstream grant pool is unavailable.`,
        CLAWROUTER_POOL_UNAVAILABLE_CODE,
      );
    }
    throw new ClawRouterCatalogRefusal(
      `ClawRouter catalog does not offer ${requestedModelId} to this key. Choose a model it offers (openclaw models list --provider clawrouter), or ask your ClawRouter admin to grant this one.`,
      CLAWROUTER_MODEL_NOT_OFFERED_CODE,
    );
  }
  return {
    baseUrl: `${rootUrl}/v1`,
    api: "openai-responses",
    apiKey,
    models: [...models.values()].toSorted((left, right) => left.id.localeCompare(right.id)),
  };
}

function readRouteMetadata(params: ProviderRuntimeModel["params"]): RouteMetadata | undefined {
  const row = asOptionalRecord(params?.[ROUTE_METADATA_KEY]);
  const baseUrl = normalizeOptionalString(row?.baseUrl);
  const api = normalizeOptionalString(row?.api);
  if (
    !baseUrl ||
    (api !== "openai-responses" &&
      api !== "openai-completions" &&
      api !== "anthropic-messages" &&
      api !== "google-generative-ai" &&
      api !== "bedrock-converse-stream")
  ) {
    return undefined;
  }
  const upstreamModel = normalizeOptionalString(row?.upstreamModel);
  return {
    api,
    baseUrl,
    ...(upstreamModel ? { upstreamModel } : {}),
  };
}

function stripRouteMetadata(
  params: ProviderRuntimeModel["params"],
): ProviderRuntimeModel["params"] {
  if (!params || !(ROUTE_METADATA_KEY in params)) {
    return params;
  }
  const { [ROUTE_METADATA_KEY]: _routeMetadata, ...remaining } = params;
  return Object.keys(remaining).length > 0 ? remaining : undefined;
}

export function normalizeClawRouterResolvedModel(
  model: ProviderRuntimeModel,
): ProviderRuntimeModel | undefined {
  const route = readRouteMetadata(model.params);
  if (!route) {
    return undefined;
  }
  return {
    ...model,
    api: route.api,
    baseUrl: route.baseUrl,
    ...(route.api === "anthropic-messages" &&
    model.id.startsWith("anthropic/") &&
    route.upstreamModel &&
    route.upstreamModel !== model.id
      ? { wireModelId: route.upstreamModel }
      : {}),
  };
}

export function prepareClawRouterRequestModel(model: ProviderRuntimeModel): ProviderRuntimeModel {
  const prepared =
    model.api === "openai-responses"
      ? {
          ...model,
          compat: {
            ...model.compat,
            retryOnServiceTierNotAllowed: true,
            ...(model.id.startsWith("openai/") && model.compat?.supportsStrictMode === undefined
              ? { supportsStrictMode: true }
              : {}),
          },
        }
      : model;
  const route = readRouteMetadata(prepared.params);
  if (!route) {
    return prepared;
  }
  return {
    ...prepared,
    params: stripRouteMetadata(prepared.params),
    ...(route.upstreamModel && route.upstreamModel !== model.id ? { id: route.upstreamModel } : {}),
  };
}

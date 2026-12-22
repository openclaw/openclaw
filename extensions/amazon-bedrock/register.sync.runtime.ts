import type { BedrockClient } from "@aws-sdk/client-bedrock";
import type { CachePointBlock } from "@aws-sdk/client-bedrock-runtime";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { hasRuntimeContextMarker, type Context, type Model } from "openclaw/plugin-sdk/llm";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { resolveAwsSdkEnvVarName } from "openclaw/plugin-sdk/provider-auth-runtime";
import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  buildProviderReplayFamilyHooks,
  normalizeProviderId,
  resolveClaudeFable5ModelIdentity,
  isReleasedAdaptiveClaudeGeneration,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  requiresClaudeDefaultSampling,
  type BedrockDiscoveryConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { createPayloadPatchStreamWrapper } from "openclaw/plugin-sdk/provider-stream-shared";
import { splitSystemPromptCacheBoundary } from "openclaw/plugin-sdk/provider-transport-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  resolveBedrockPromptCachePolicy,
  resolveBedrockCachePoint,
  resolveBedrockCacheRetention,
  type BedrockPromptCachePolicy,
} from "./bedrock-options.js";
import { loadBedrockControlPlaneSdk, runBedrockControlPlaneRequest } from "./control-plane.js";
import { bedrockMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";
import { streamSimpleBedrock } from "./stream.runtime.js";
import {
  resolveBedrockNativeThinkingLevelMap,
  resolveBedrockClaudeThinkingProfile,
  supportsBedrockNativeMaxEffort,
} from "./thinking-policy.js";

type GuardrailConfig = {
  guardrailIdentifier: string;
  guardrailVersion: string;
  streamProcessingMode?: "sync" | "async";
  trace?: "enabled" | "disabled" | "enabled_full";
};

type AmazonBedrockPluginConfig = {
  discovery?: BedrockDiscoveryConfig;
  guardrail?: GuardrailConfig;
};

const BEDROCK_SERVICE_TIER_VALUES = ["flex", "priority", "default", "reserved"] as const;
type BedrockServiceTier = (typeof BEDROCK_SERVICE_TIER_VALUES)[number];

function isAnthropicBedrockModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.includes("anthropic.claude") || normalized.includes("anthropic/claude")) {
    return true;
  }
  if (
    /^arn:aws(-cn|-us-gov)?:bedrock:/.test(normalized) &&
    normalized.includes(":application-inference-profile/")
  ) {
    const profileId = normalized.split(":application-inference-profile/")[1] ?? "";
    return profileId.includes("claude");
  }
  return false;
}

const bedrockStreamFn: StreamFn = (model, context, options) => {
  if (model.api !== "bedrock-converse-stream") {
    throw new Error(`Amazon Bedrock stream received unsupported API: ${model.api}`);
  }
  // The API check narrows the generic host model to the transport contract.
  return streamSimpleBedrock(model as Parameters<typeof streamSimpleBedrock>[0], context, options);
};

function createBedrockNoCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? bedrockStreamFn;
  return (model, context, options) =>
    underlying(model, context, {
      ...options,
      cacheRetention: "none",
    });
}

/**
 * Detect Bedrock application inference profile ARNs — these are the only IDs
 * where model-name-based checks fail because the ARN is opaque.
 * System-defined profiles (us., eu., global.) and base model IDs always
 * contain the model name and are handled by the shared model runtime natively.
 */
const BEDROCK_APP_INFERENCE_PROFILE_RE =
  /^arn:aws(-cn|-us-gov)?:bedrock:.*:application-inference-profile\//i;

function isBedrockAppInferenceProfile(modelId: string): boolean {
  return BEDROCK_APP_INFERENCE_PROFILE_RE.test(modelId);
}

/**
 * Resolve the underlying foundation model for an application inference profile
 * via GetInferenceProfile. Results are cached so we only call the API once per
 * profile ARN. Returns traits needed for request shaping when the model id is
 * otherwise opaque.
 *
 * Region is extracted from the profile ARN itself to avoid mismatches when
 * the OpenClaw config region differs from the profile's home region.
 */
type BedrockAppProfileTraits = {
  cachePolicy: BedrockPromptCachePolicy | undefined;
  omitTemperature: boolean;
  canonicalModelId?: string;
};

const appProfileTraitsCache = new Map<string, BedrockAppProfileTraits>();

async function resolveAppProfileTraits(
  modelId: string,
  fallbackRegion: string | undefined,
  signal: AbortSignal | undefined,
  profileName: string | undefined,
): Promise<BedrockAppProfileTraits> {
  const cached = appProfileTraitsCache.get(modelId);
  if (cached) {
    return cached;
  }
  let client: BedrockClient | undefined;
  try {
    signal?.throwIfAborted();
    const region = modelId.split(":")[3] || fallbackRegion;
    const sdk = await loadBedrockControlPlaneSdk();
    signal?.throwIfAborted();
    const controlPlaneClient = sdk.createClient(region);
    client = controlPlaneClient;
    const command = sdk.createGetInferenceProfileCommand({ inferenceProfileIdentifier: modelId });
    const resp = await runBedrockControlPlaneRequest({
      operation: "Bedrock GetInferenceProfile",
      signal,
      send: (options) => controlPlaneClient.send(command, options),
    });
    const models = resp.models ?? [];
    const modelArns = models.map((model) => model.modelArn ?? "");
    const cachePolicies = modelArns.map((id) => resolveBedrockPromptCachePolicy({ id }));
    const traits: BedrockAppProfileTraits = {
      cachePolicy:
        cachePolicies.length > 0 &&
        cachePolicies.every((policy) => policy === "claude" || policy === "claude-short")
          ? cachePolicies.includes("claude-short")
            ? "claude-short"
            : "claude"
          : undefined,
      omitTemperature: modelArns.some((id) => requiresClaudeDefaultSampling({ id })),
    };
    const canonicalModelIds = new Set(
      modelArns.map((arn) => resolveClaudeModelIdentity({ id: arn.split("/").pop() ?? arn })),
    );
    const [canonicalModelId] = canonicalModelIds;
    if (canonicalModelIds.size === 1 && canonicalModelId?.startsWith("claude-")) {
      traits.canonicalModelId = canonicalModelId;
    }
    appProfileTraitsCache.set(modelId, traits);
    return traits;
  } catch {
    // Caller cancellation is terminal; only provider/control-plane failures use heuristics.
    signal?.throwIfAborted();
    // Transient failures (throttling, network, IAM) should not be cached —
    // return the heuristic fallback but allow retry on the next request.
    const nameRef = { id: profileName ?? "" };
    return {
      cachePolicy: isAnthropicBedrockModel(modelId) ? "claude-short" : undefined,
      omitTemperature: requiresClaudeDefaultSampling({ id: modelId }),
      ...(isReleasedAdaptiveClaudeGeneration(nameRef)
        ? { canonicalModelId: resolveClaudeModelIdentity(nameRef) }
        : {}),
    };
  } finally {
    client?.destroy();
  }
}

type BedrockContentBlock = Record<string, unknown>;
type BedrockMessage = { role?: string; content?: BedrockContentBlock[] };

function hasCachePoint(blocks: BedrockContentBlock[] | undefined): boolean {
  return blocks?.some((b) => b.cachePoint != null) === true;
}

/**
 * Inject Bedrock Converse cache points into the payload when the shared runtime skipped them
 * because it didn't recognize the model ID (application inference profiles).
 */
function injectBedrockCachePoints(
  payload: Record<string, unknown>,
  cachePoint: CachePointBlock | undefined,
  context: Context,
): void {
  if (!cachePoint) {
    return;
  }
  const point = { cachePoint };

  const system = payload.system as BedrockContentBlock[] | undefined;
  if (Array.isArray(system) && system.length > 0 && !hasCachePoint(system)) {
    const split = context.systemPrompt && splitSystemPromptCacheBoundary(context.systemPrompt);
    if (!split || split.stablePrefix) {
      system.splice(split ? 1 : system.length, 0, point);
    }
  }

  // Unresolved profiles use transient carriers. Conversion has removed their
  // flags, so fallback injection cannot safely select a conversation anchor.
  if (context.messages.some(hasRuntimeContextMarker)) {
    return;
  }

  // Bedrock Converse uses lowercase roles ("user" / "assistant").
  const messages = payload.messages as BedrockMessage[] | undefined;
  if (Array.isArray(messages)) {
    let remaining = 2;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "user" && Array.isArray(message.content)) {
        if (!hasCachePoint(message.content)) {
          message.content.push(point);
        }
        if (--remaining === 0) {
          break;
        }
      }
    }
  }
}

export function registerAmazonBedrockPlugin(api: OpenClawPluginApi): void {
  // Keep registration-local constants inside the function so partial module
  // initialization during test bootstrap cannot trip TDZ reads.
  const providerId = "amazon-bedrock";
  // Match region from bedrock-runtime (Converse API) URLs.
  // e.g. https://bedrock-runtime.us-east-1.amazonaws.com
  const bedrockRegionRe = /bedrock-runtime\.([a-z0-9-]+)\.amazonaws\./;
  const bedrockContextOverflowPatterns = [
    /ValidationException.*(?:input is too long|max input token|input token.*exceed)/i,
    /ValidationException.*(?:exceeds? the (?:maximum|max) (?:number of )?(?:input )?tokens)/i,
    /ModelStreamErrorException.*(?:Input is too long|too many input tokens)/i,
  ] as const;
  const deprecatedTemperatureValidationRe =
    /ValidationException[\s\S]*(?:invalid_request_error[\s\S]*)?temperature[\s\S]*deprecated|ValidationException[\s\S]*deprecated[\s\S]*temperature/i;
  const anthropicByModelReplayHooks = buildProviderReplayFamilyHooks({
    family: "anthropic-by-model",
  });
  const startupPluginConfig = (api.pluginConfig ?? {}) as AmazonBedrockPluginConfig;

  function resolveCurrentPluginConfig(
    config: OpenClawConfig | undefined,
  ): AmazonBedrockPluginConfig | undefined {
    const runtimePluginConfig = resolvePluginConfigObject(config, providerId);
    return (
      (runtimePluginConfig as AmazonBedrockPluginConfig | undefined) ??
      (config ? undefined : startupPluginConfig)
    );
  }

  api.registerEmbeddingProvider(bedrockMemoryEmbeddingProviderAdapter);

  function omitUnsupportedClaudePayloadTemperature(payload: Record<string, unknown>): void {
    const inferenceConfig = payload.inferenceConfig;
    if (!inferenceConfig || typeof inferenceConfig !== "object") {
      return;
    }
    delete (inferenceConfig as Record<string, unknown>).temperature;
  }

  function extractRegionFromBaseUrl(baseUrl: string | undefined): string | undefined {
    if (!baseUrl) {
      return undefined;
    }
    return bedrockRegionRe.exec(baseUrl)?.[1];
  }

  function resolveBedrockRegion(
    config: { models?: { providers?: Record<string, unknown> } } | undefined,
    selectedProvider: string,
  ): string | undefined {
    const providers = config?.models?.providers ?? {};
    const exact = (providers[selectedProvider] as { baseUrl?: string } | undefined)?.baseUrl;
    const exactRegion = extractRegionFromBaseUrl(exact);
    if (exactRegion) {
      return exactRegion;
    }
    // Exact provider configuration takes precedence over aliases such as "bedrock".
    for (const [key, value] of Object.entries(providers)) {
      if (
        key === selectedProvider ||
        normalizeProviderId(key) !== normalizeProviderId(selectedProvider)
      ) {
        continue;
      }
      const region = extractRegionFromBaseUrl((value as { baseUrl?: string }).baseUrl);
      if (region) {
        return region;
      }
    }
    return undefined;
  }

  api.registerProvider({
    id: providerId,
    hookAliases: ["bedrock-converse-stream"],
    label: "Amazon Bedrock",
    docsPath: "/providers/models",
    auth: [],
    catalog: {
      order: "simple",
      run: (ctx) =>
        runLiveProviderCatalog({
          providerId,
          run: async () => {
            const { resolveImplicitBedrockProvider } = await import("./discovery.js");
            const currentPluginConfig = resolveCurrentPluginConfig(ctx.config);
            const implicit = await resolveImplicitBedrockProvider({
              discoveryMode: "strict",
              pluginConfig: currentPluginConfig,
              env: ctx.env,
            });
            return implicit ? { provider: implicit } : null;
          },
        }),
    },
    resolveConfigApiKey: ({ env }) => resolveAwsSdkEnvVarName(env),
    normalizeResolvedModel: ({ modelId, model }) => {
      const thinkingLevelMap = resolveBedrockNativeThinkingLevelMap(modelId, model.params);
      if (!thinkingLevelMap) {
        return undefined;
      }
      const reasoning =
        model.reasoning ||
        resolveClaudeFable5ModelIdentity({ id: modelId, params: model.params }) !== undefined ||
        resolveClaudeMythos5ModelIdentity({ id: modelId, params: model.params }) !== undefined ||
        resolveClaudeOpus5ModelIdentity({ id: modelId, params: model.params }) !== undefined;
      const current = model.thinkingLevelMap;
      const currentEfforts = current as Record<string, string | null | undefined> | undefined;
      if (
        reasoning === model.reasoning &&
        Object.entries(thinkingLevelMap).every(
          ([level, effort]) => currentEfforts?.[level] === effort,
        )
      ) {
        return undefined;
      }
      return {
        ...model,
        reasoning,
        thinkingLevelMap: { ...thinkingLevelMap, ...current },
      };
    },
    supportsSystemPromptCacheBoundary: true,
    createStreamFn: ({ model }) =>
      model.api === "bedrock-converse-stream" ? bedrockStreamFn : undefined,
    ...anthropicByModelReplayHooks,
    wrapStreamFn: ({ provider, modelId, config, model, streamFn, thinkingLevel, extraParams }) => {
      const currentPluginConfig = resolveCurrentPluginConfig(config);
      const currentGuardrail = currentPluginConfig?.guardrail;
      const modelRef = { id: modelId, params: model?.params };
      const fable5 = resolveClaudeFable5ModelIdentity(modelRef) !== undefined;
      const opus5 = resolveClaudeOpus5ModelIdentity(modelRef) !== undefined;
      const sonnet5 = resolveClaudeSonnet5ModelIdentity(modelRef) !== undefined;
      const canonicalModelId = resolveClaudeModelIdentity(modelRef);
      const supportsNativeMax = supportsBedrockNativeMaxEffort(modelId, model?.params);
      const heuristicMatch = isAnthropicBedrockModel(modelId);
      // Opaque application profiles may resolve to Claude through GetInferenceProfile.
      let wrapped =
        resolveBedrockPromptCachePolicy(modelRef) === "nova" ||
        heuristicMatch ||
        canonicalModelId.startsWith("claude-") ||
        isBedrockAppInferenceProfile(modelId)
          ? streamFn
          : createBedrockNoCacheWrapper(streamFn);
      if (wrapped && currentGuardrail?.guardrailIdentifier && currentGuardrail.guardrailVersion) {
        wrapped = createPayloadPatchStreamWrapper(wrapped, ({ payload }) => {
          payload.guardrailConfig = {
            guardrailIdentifier: currentGuardrail.guardrailIdentifier,
            guardrailVersion: currentGuardrail.guardrailVersion,
            ...(currentGuardrail.streamProcessingMode
              ? { streamProcessingMode: currentGuardrail.streamProcessingMode }
              : {}),
            ...(currentGuardrail.trace ? { trace: currentGuardrail.trace } : {}),
          };
        });
      }

      let serviceTier: BedrockServiceTier | undefined;
      const rawServiceTier = extraParams?.serviceTier ?? extraParams?.service_tier;
      if (typeof rawServiceTier === "string") {
        const normalized = rawServiceTier.trim().toLowerCase();
        serviceTier = BEDROCK_SERVICE_TIER_VALUES.find((candidate) => candidate === normalized);
        if (!serviceTier) {
          api.logger.warn(`ignoring invalid Bedrock service_tier param: ${rawServiceTier}`);
        }
      }
      if (serviceTier && wrapped) {
        if ((fable5 || opus5 || sonnet5) && serviceTier !== "default") {
          const modelLabel = fable5 ? "Fable 5" : opus5 ? "Opus 5" : "Sonnet 5";
          api.logger.warn(
            `ignoring unsupported ${modelLabel} Bedrock service tier: ${serviceTier}`,
          );
        } else {
          wrapped = createPayloadPatchStreamWrapper(
            wrapped,
            ({ payload }) => {
              payload.serviceTier ??= { type: serviceTier };
            },
            {
              shouldPatch: ({ model: payloadModel }) =>
                payloadModel.api === "bedrock-converse-stream",
            },
          );
        }
      }

      const region =
        resolveBedrockRegion(config, provider) ??
        extractRegionFromBaseUrl(model?.baseUrl) ??
        currentPluginConfig?.discovery?.region;
      const mayNeedCacheInjection =
        isBedrockAppInferenceProfile(modelId) && !resolveBedrockPromptCachePolicy(modelRef);
      const shouldOmitTemperature = requiresClaudeDefaultSampling(modelRef);
      const shouldPatchMaxThinking = supportsNativeMax && thinkingLevel === "max";
      const shouldPatchPayload = shouldOmitTemperature || shouldPatchMaxThinking;
      const needsProfileIdentity =
        isBedrockAppInferenceProfile(modelId) && !canonicalModelId.startsWith("claude-");

      if (
        !region &&
        !mayNeedCacheInjection &&
        !needsProfileIdentity &&
        !shouldOmitTemperature &&
        !shouldPatchMaxThinking
      ) {
        return wrapped;
      }

      const underlying = wrapped ?? streamFn;
      if (!underlying) {
        return wrapped;
      }
      return (streamModel, context, options) => {
        const merged = { ...options, ...(region ? { region } : {}) };
        if (shouldOmitTemperature) {
          delete merged.temperature;
        }

        const originalOnPayload = merged.onPayload;
        const patchPayload = (
          payload: unknown,
          payloadModel: Model,
          traits?: BedrockAppProfileTraits,
        ) => {
          if (payload && typeof payload === "object") {
            const payloadRecord = payload as Record<string, unknown>;
            if (traits) {
              injectBedrockCachePoints(
                payloadRecord,
                // Unresolved profiles retain the shared runtime's short-cache default.
                resolveBedrockCachePoint(
                  traits.cachePolicy,
                  resolveBedrockCacheRetention(traits.cachePolicy, merged.cacheRetention),
                ),
                context,
              );
            }
            if (shouldPatchMaxThinking) {
              const fields = asOptionalRecord(payloadRecord.additionalModelRequestFields) ?? {};
              const outputConfig = asOptionalRecord(fields.output_config) ?? {};
              outputConfig.effort = "max";
              fields.output_config = outputConfig;
              payloadRecord.additionalModelRequestFields = fields;
            }
            if (shouldOmitTemperature || traits?.omitTemperature) {
              omitUnsupportedClaudePayloadTemperature(payloadRecord);
            }
          }
          return originalOnPayload?.(payload, payloadModel);
        };
        if (needsProfileIdentity) {
          // Opaque application profiles take their Claude contract from the backing model.
          return resolveAppProfileTraits(modelId, region, merged.signal, streamModel.name).then(
            (traits) => {
              if (mayNeedCacheInjection || traits.omitTemperature) {
                merged.onPayload = (payload, payloadModel) =>
                  patchPayload(payload, payloadModel, traits);
              } else if (shouldPatchPayload) {
                merged.onPayload = patchPayload;
              }
              return underlying(
                traits.canonicalModelId
                  ? {
                      ...streamModel,
                      params: { ...streamModel.params, canonicalModelId: traits.canonicalModelId },
                    }
                  : streamModel,
                context,
                merged,
              );
            },
          );
        }
        if (mayNeedCacheInjection) {
          merged.onPayload = async (payload, payloadModel) =>
            patchPayload(
              payload,
              payloadModel,
              await resolveAppProfileTraits(modelId, region, merged.signal, streamModel.name),
            );
        } else if (shouldPatchPayload) {
          merged.onPayload = patchPayload;
        }
        return underlying(streamModel, context, merged);
      };
    },
    matchesContextOverflowError: ({ errorMessage }) =>
      bedrockContextOverflowPatterns.some((pattern) => pattern.test(errorMessage)),
    classifyFailoverReason: ({ errorMessage }) => {
      if (/ThrottlingException|Too many concurrent requests/i.test(errorMessage)) {
        return "rate_limit";
      }
      if (/ModelNotReadyException/i.test(errorMessage)) {
        return "overloaded";
      }
      if (deprecatedTemperatureValidationRe.test(errorMessage)) {
        return "format";
      }
      return undefined;
    },
    resolveThinkingProfile: ({ modelId, params }) =>
      resolveBedrockClaudeThinkingProfile(modelId, params),
  });
}

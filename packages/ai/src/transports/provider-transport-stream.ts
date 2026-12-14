import type { Api, Model, SimpleStreamOptions, StreamFn } from "@openclaw/llm-core";
import { getAiTransportHost } from "../host.js";
import { clampMaxTokensToModel } from "../providers/simple-options.js";
import {
  applyAnthropicThinkingOptions,
  resolveAnthropicTransportOptions,
} from "./anthropic-transport-options.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import { resolveCompletionsMaxTokens } from "./openai-completions-params.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { OPENAI_RESPONSES_APIS } from "./openai-responses-contracts.js";
import {
  resolveResponsesMaxTokens,
  sanitizeOpenAICodexResponsesParams,
} from "./openai-responses-params-internal.js";
import { resolveOpenAIResponsesRequestServiceTier } from "./openai-responses-payload-policy.js";
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "./openai-responses-transport.js";
import { resolveOpencodeSessionHeaders } from "./session-affinity.js";

const SIMPLE_TRANSPORT_API_ALIAS: Record<string, Api> = {
  "openai-completions": "openclaw-openai-completions-transport",
  "anthropic-messages": "openclaw-anthropic-messages-transport",
  "google-generative-ai": "openclaw-google-generative-ai-transport",
};

type ProviderTransportStreamContext = {
  cfg?: unknown;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

function createProviderOwnedGoogleTransportStreamFn(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): StreamFn | undefined {
  const resolveStream = (provider: string) =>
    getAiTransportHost().plugin.resolveProviderStream({
      provider,
      config: ctx?.cfg,
      workspaceDir: ctx?.workspaceDir,
      env: ctx?.env,
      context: {
        config: ctx?.cfg,
        agentDir: ctx?.agentDir,
        workspaceDir: ctx?.workspaceDir,
        provider: model.provider,
        modelId: model.id,
        model,
      },
    });
  const streamFn = resolveStream(model.provider) ?? resolveStream("google") ?? undefined;
  return streamFn
    ? (requestModel, context, options) =>
        streamFn(requestModel, context, {
          ...options,
          headers: resolveOpencodeSessionHeaders(requestModel, options),
        })
    : undefined;
}

type OutputOptions = Pick<SimpleStreamOptions, "maxTokens" | "reasoning" | "thinkingBudgets">;
type OutputReservation = (
  model: Model,
  options: OutputOptions,
) => number | undefined | Promise<number | undefined>;

const reserveGenerateContent: OutputReservation = async (model, options) => {
  if (!options.maxTokens || !model.reasoning) {
    return options.maxTokens;
  }
  const { buildGoogleGenerationConfig, buildGoogleSimpleThinking } =
    await import("../providers/google-shared.js");
  const thinking = buildGoogleSimpleThinking(model, options);
  return buildGoogleGenerationConfig(model, thinking, options.maxTokens).maxOutputTokens;
};

const reserveResponses: OutputReservation = (model, options) =>
  sanitizeOpenAICodexResponsesParams(model, {
    max_output_tokens: resolveResponsesMaxTokens(model, options),
  }).max_output_tokens;

type TransportDispatch = {
  reserveOutput?: OutputReservation;
  create: (model: Model, ctx?: ProviderTransportStreamContext) => StreamFn | undefined;
  cachePrewarm?: true;
};

const responsesTransport: TransportDispatch = {
  create: createOpenAIResponsesTransportStreamFn,
  cachePrewarm: true,
  reserveOutput: reserveResponses,
};

const TRANSPORT_STREAM_FACTORIES = new Map<Api, TransportDispatch>([
  ["openai-responses", responsesTransport],
  ["openai-chatgpt-responses", responsesTransport],
  [
    "openai-completions",
    {
      create: createOpenAICompletionsTransportStreamFn,
      reserveOutput: (model, options) =>
        resolveCompletionsMaxTokens(model, options.maxTokens, "managed").maxTokens,
    },
  ],
  [
    "azure-openai-responses",
    { ...responsesTransport, create: createAzureOpenAIResponsesTransportStreamFn },
  ],
  [
    "anthropic-messages",
    {
      create: createAnthropicMessagesTransportStreamFn,
      cachePrewarm: true,
      reserveOutput(model, options) {
        // SAFETY: This callback is selected only by the anthropic-messages API entry.
        return resolveAnthropicTransportOptions(model as Model<"anthropic-messages">, options)
          .maxTokens;
      },
    },
  ],
  [
    "google-generative-ai",
    {
      create: createProviderOwnedGoogleTransportStreamFn,
      reserveOutput: reserveGenerateContent,
    },
  ],
]);

export async function resolveRequestOutputTokens(
  model: Model,
  options: OutputOptions,
  strategy: string | undefined,
): Promise<number | undefined> {
  if (strategy === "anthropic-vertex") {
    // SAFETY: The selected Vertex stream uses the Anthropic Messages contract.
    const transportModel = model as Model<"anthropic-messages">;
    const resolved = {
      maxTokens: Math.floor(
        clampMaxTokensToModel(transportModel, options.maxTokens ?? transportModel.maxTokens),
      ),
    };
    applyAnthropicThinkingOptions(transportModel, resolved, options, "provider");
    return resolved.maxTokens;
  }
  return strategy === `boundary-aware:${model.api}`
    ? TRANSPORT_STREAM_FACTORIES.get(model.api)?.reserveOutput?.(model, options)
    : undefined;
}

function createSupportedTransportStreamFn(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): StreamFn | undefined {
  return TRANSPORT_STREAM_FACTORIES.get(model.api)?.create(model, ctx);
}

export function resolvePromptCachePrewarmRefusal(
  model: Pick<Model, "api" | "baseUrl" | "id" | "provider">,
  requestParams?: Record<string, unknown>,
): string | undefined {
  if (
    requestParams?.cacheRetention === "none" ||
    !TRANSPORT_STREAM_FACTORIES.get(model.api)?.cachePrewarm
  ) {
    return "no known warmable lifetime";
  }
  // OpenAI rejects `prompt_cache_options.prewarm` on the ultrafast tier (400 unsupported_value).
  return resolveOpenAIResponsesRequestServiceTier(model, requestParams) === "ultrafast"
    ? "prewarm unsupported on the ultrafast tier"
    : undefined;
}

export function resolveTransportAwareSimpleApi(api: Api): Api | undefined {
  if (OPENAI_RESPONSES_APIS.has(api)) {
    const alias = `openclaw-${api}-transport` as Api;
    return OPENAI_RESPONSES_APIS.has(alias) ? alias : undefined;
  }
  return SIMPLE_TRANSPORT_API_ALIAS[api];
}

export function createTransportAwareStreamFnForModel(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): StreamFn | undefined {
  if (!getAiTransportHost().requiresManagedTransport(model)) {
    return undefined;
  }
  const createStream = TRANSPORT_STREAM_FACTORIES.get(model.api)?.create;
  if (!createStream) {
    throw new Error(
      `Model-provider request.proxy/request.tls/localService is not yet supported for api "${model.api}"`,
    );
  }
  const streamFn = createStream(model, ctx);
  if (!streamFn) {
    throw new Error(`Managed transport stream is unavailable for api "${model.api}"`);
  }
  return streamFn;
}

export {
  createSupportedTransportStreamFn as createOpenClawTransportStreamFnForModel,
  createSupportedTransportStreamFn as createBoundaryAwareStreamFnForModel,
  createTransportAwareStreamFnForModel as buildTransportAwareSimpleStreamFn,
};

export function prepareTransportAwareSimpleModel<TApi extends Api>(
  model: Model<TApi>,
  ctx?: ProviderTransportStreamContext,
): Model {
  const streamFn = createTransportAwareStreamFnForModel(model as Model, ctx);
  const alias = resolveTransportAwareSimpleApi(model.api);
  if (!streamFn || !alias) {
    return model;
  }
  return getAiTransportHost().inheritManagedTransport(model, {
    ...model,
    api: alias,
  });
}

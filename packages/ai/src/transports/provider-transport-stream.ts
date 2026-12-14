import type { Api, Model, StreamFn } from "@openclaw/llm-core";
import { getAiTransportHost } from "../host.js";
import {
  applyAnthropicThinkingOptions,
  resolveCompletionTokenReservation,
} from "./anthropic-transport-options.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { OPENAI_RESPONSES_APIS } from "./openai-responses-contracts.js";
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

type OutputReservation = (
  ...args: Parameters<typeof resolveCompletionTokenReservation>
) => number | Promise<number>;

const reserveGenerateContent: OutputReservation = async (
  model,
  maxTokens,
  reasoning,
  thinkingBudgets,
) => {
  if (!model.reasoning) {
    return maxTokens;
  }
  const { buildGoogleGenerationConfig, buildGoogleSimpleThinking } =
    await import("../providers/google-shared.js");
  const thinking = buildGoogleSimpleThinking(model, { reasoning, thinkingBudgets });
  return buildGoogleGenerationConfig(model, thinking, maxTokens).maxOutputTokens ?? maxTokens;
};

type TransportDispatch = {
  reserveOutput?: OutputReservation;
  create?: (model: Model, ctx?: ProviderTransportStreamContext) => StreamFn | undefined;
  cachePrewarm?: true;
};

const TRANSPORT_STREAM_FACTORIES = new Map<Api, TransportDispatch>([
  ["openai-responses", { create: createOpenAIResponsesTransportStreamFn, cachePrewarm: true }],
  [
    "openai-chatgpt-responses",
    { create: createOpenAIResponsesTransportStreamFn, cachePrewarm: true },
  ],
  ["openai-completions", { create: createOpenAICompletionsTransportStreamFn }],
  [
    "azure-openai-responses",
    { create: createAzureOpenAIResponsesTransportStreamFn, cachePrewarm: true },
  ],
  [
    "anthropic-messages",
    {
      create: createAnthropicMessagesTransportStreamFn,
      cachePrewarm: true,
      reserveOutput(model, maxTokens, reasoning, thinkingBudgets) {
        const resolved = { maxTokens };
        applyAnthropicThinkingOptions(
          model as Model<"anthropic-messages">,
          resolved,
          { reasoning, thinkingBudgets },
          "transport",
        );
        return resolved.maxTokens;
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
  ["google-vertex", { reserveOutput: reserveGenerateContent }],
]);

export async function resolveRequestOutputTokens(
  ...args: Parameters<typeof resolveCompletionTokenReservation>
): Promise<number> {
  const [model, maxTokens] = args;
  const reserve = TRANSPORT_STREAM_FACTORIES.get(model.api)?.reserveOutput;
  return reserve
    ? reserve(...args)
    : Math.max(maxTokens, resolveCompletionTokenReservation(...args));
}

function createSupportedTransportStreamFn(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): StreamFn | undefined {
  return TRANSPORT_STREAM_FACTORIES.get(model.api)?.create?.(model, ctx);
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

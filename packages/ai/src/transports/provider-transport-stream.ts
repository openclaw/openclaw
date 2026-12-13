import type { Api, Model, StreamFn } from "@openclaw/llm-core";
import { getAiTransportHost } from "../host.js";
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

type TransportDispatch = {
  create: (model: Model, ctx?: ProviderTransportStreamContext) => StreamFn | undefined;
  /**
   * The transport sends `StreamOptions.cachePrewarm` as a cache read without output: Anthropic
   * Messages `max_tokens: 0`, OpenAI Responses `prompt_cache_options.prewarm`.
   */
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
  ["anthropic-messages", { create: createAnthropicMessagesTransportStreamFn, cachePrewarm: true }],
  ["google-generative-ai", { create: createProviderOwnedGoogleTransportStreamFn }],
]);

function createSupportedTransportStreamFn(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): StreamFn | undefined {
  return TRANSPORT_STREAM_FACTORIES.get(model.api)?.create(model, ctx);
}

/**
 * Why this request cannot renew a prompt cache as a `cachePrewarm`, or undefined when it can.
 * Any other transport would answer a prewarm as an ordinary generation, and a request sent with
 * `cacheRetention: "none"` carries no cache to renew.
 */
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
  // The tier is the one the request asks for, before model restrictions: a model without
  // Ultrafast refuses the request rather than sending Fast.
  return resolveOpenAIResponsesRequestServiceTier(model, requestParams) === "ultrafast"
    ? "prewarm unsupported on the ultrafast tier"
    : undefined;
}

/** Maps public model APIs to the internal transport API id used by simple runtime dispatch. */
export function resolveTransportAwareSimpleApi(api: Api): Api | undefined {
  if (OPENAI_RESPONSES_APIS.has(api)) {
    const alias = `openclaw-${api}-transport` as Api;
    return OPENAI_RESPONSES_APIS.has(alias) ? alias : undefined;
  }
  return SIMPLE_TRANSPORT_API_ALIAS[api];
}

/** Creates a managed transport stream only when request overrides require it. */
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

// Public entry points share the same transport dispatch; managed selection retains its guard.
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

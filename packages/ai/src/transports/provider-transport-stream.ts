import type { Api, Model, SimpleStreamOptions, StreamFn } from "@openclaw/llm-core";
import { getAiTransportHost } from "../host.js";
import {
  ANTHROPIC_MESSAGES_API,
  MANAGED_ANTHROPIC_MESSAGES_API,
} from "./anthropic-messages-api.js";
import { resolveAnthropicTransportOptions } from "./anthropic-transport-options.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import { resolveOpenAICompletionsCompat } from "./openai-completions-compat.js";
import { resolveManagedCompletionsOutput } from "./openai-completions-params.js";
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
  [ANTHROPIC_MESSAGES_API]: MANAGED_ANTHROPIC_MESSAGES_API,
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
): TransportStream | undefined {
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
  const streamFn: TransportStream | undefined =
    resolveStream(model.provider) ?? resolveStream("google");
  if (!streamFn) {
    return undefined;
  }
  const wrapped: TransportStream = (requestModel, context, options) =>
    streamFn(requestModel, context, {
      ...options,
      headers: resolveOpencodeSessionHeaders(requestModel, options),
    });
  wrapped.resolveOutputTokens = streamFn.resolveOutputTokens;
  return wrapped;
}

type OutputOptions = Pick<
  SimpleStreamOptions,
  "maxTokens" | "reasoning" | "thinkingBudgets" | "responseFormat"
> & {
  hasTools?: boolean;
  extraBody?: Readonly<Record<string, unknown>>;
};
/** Only this window is enforced by the encoder. A wrapper may require a smaller one. */
export type TransportOutputClamp = Readonly<{
  contextWindow: number;
  minimumTokens: number;
  fixedTokens?: number;
}>;
type OutputLimit =
  | number
  | {
      maxTokens: number | null | undefined;
      contextWindow?: number;
      outputClamp?: TransportOutputClamp;
      omitsResponseFormat?: boolean;
      additionalInput?: unknown;
    }
  | null
  | undefined;
type OutputReservation = (
  model: Model,
  options: OutputOptions,
  transportLimit?: OutputLimit,
) => OutputLimit | Promise<OutputLimit>;
export type TransportStream = StreamFn & { resolveOutputTokens?: OutputReservation };

export function resolveWrappedOutputReservation(
  base: OutputReservation | undefined,
  wrapper: OutputReservation | undefined,
): OutputReservation | undefined {
  if (!base || wrapper === base) {
    return wrapper;
  }
  return async (model, options) => {
    const limit = await base(model, options);
    const resolved = await wrapper?.(model, options, limit);
    if (limit && typeof limit === "object" && limit.contextWindow !== undefined) {
      if (resolved && typeof resolved === "object") {
        const result = {
          ...resolved,
          contextWindow: Math.min(
            limit.contextWindow,
            resolved.contextWindow ?? limit.contextWindow,
          ),
        };
        // A wrapper can spread the base reservation and then replace its cap.
        // The original encoder bound no longer describes that payload.
        if (result.maxTokens !== limit.maxTokens && result.outputClamp === limit.outputClamp) {
          delete result.outputClamp;
        }
        return result;
      }
      return { maxTokens: resolved, contextWindow: limit.contextWindow };
    }
    return resolved;
  };
}

const reserveResponses: OutputReservation = (model, options) =>
  sanitizeOpenAICodexResponsesParams(model, {
    max_output_tokens: resolveResponsesMaxTokens(model, options),
  }).max_output_tokens;

type TransportDispatch = {
  reserveOutput?: OutputReservation;
  create: (model: Model, ctx?: ProviderTransportStreamContext) => TransportStream | undefined;
};

const responsesTransport: TransportDispatch = {
  create: createOpenAIResponsesTransportStreamFn,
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
        resolveManagedCompletionsOutput(
          model,
          options.maxTokens,
          options.extraBody,
          options.hasTools,
          options.responseFormat,
        ),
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
      reserveOutput(model, options) {
        // SAFETY: This callback is selected only by the anthropic-messages API entry.
        return resolveAnthropicTransportOptions(model as Model<"anthropic-messages">, options)
          .maxTokens;
      },
    },
  ],
  ["google-generative-ai", { create: createProviderOwnedGoogleTransportStreamFn }],
]);

/**
 * How each API's transport sends `StreamOptions.cachePrewarm`, a read of the cached prefix: with no
 * output (Anthropic `max_tokens: 0`, OpenAI Responses `prompt_cache_options.prewarm`) or with a
 * one-token output cap where the API has no zero-output request. Other APIs would answer the
 * prewarm as an ordinary request.
 */
const PROMPT_CACHE_PREWARM_FORMS = new Map<Api, "no output" | "one output token">([
  ["openai-responses", "no output"],
  ["openai-chatgpt-responses", "no output"],
  ["azure-openai-responses", "no output"],
  ["anthropic-messages", "no output"],
  ["openai-completions", "one output token"],
]);

function createSupportedTransportStreamFn(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): TransportStream | undefined {
  const dispatch = TRANSPORT_STREAM_FACTORIES.get(model.api);
  return dispatch && createTransportStream(dispatch, model, ctx);
}

function createTransportStream(
  dispatch: TransportDispatch,
  model: Model,
  ctx?: ProviderTransportStreamContext,
): TransportStream | undefined {
  const stream = dispatch.create(model, ctx);
  return stream && dispatch.reserveOutput
    ? Object.assign(stream, { resolveOutputTokens: dispatch.reserveOutput })
    : stream;
}

export { isPromptCachePrewarmRefusal } from "./anthropic-prewarm.js";

export function resolvePromptCachePrewarmRefusal(
  model: Pick<Model, "api" | "baseUrl" | "id" | "provider" | "compat" | "reasoning">,
  requestParams?: Record<string, unknown>,
): string | undefined {
  const form = PROMPT_CACHE_PREWARM_FORMS.get(model.api);
  if (requestParams?.cacheRetention === "none" || !form) {
    return "no known warmable lifetime";
  }
  // Only Chat Completions caps a prewarm at one token; a route that fails a cut-short reply cannot.
  if (
    form === "one output token" &&
    // SAFETY: only openai-completions maps to the one-token form.
    !resolveOpenAICompletionsCompat(model as Model<"openai-completions">).returnsTruncatedOutput
  ) {
    return "prewarm unsupported on this route";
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
  return Object.hasOwn(SIMPLE_TRANSPORT_API_ALIAS, api)
    ? SIMPLE_TRANSPORT_API_ALIAS[api]
    : undefined;
}

export function createTransportAwareStreamFnForModel(
  model: Model,
  ctx?: ProviderTransportStreamContext,
): TransportStream | undefined {
  if (!getAiTransportHost().requiresManagedTransport(model)) {
    return undefined;
  }
  const dispatch = TRANSPORT_STREAM_FACTORIES.get(model.api);
  if (!dispatch) {
    throw new Error(
      `Model-provider request.proxy/request.tls/localService is not yet supported for api "${model.api}"`,
    );
  }
  const streamFn = createTransportStream(dispatch, model, ctx);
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

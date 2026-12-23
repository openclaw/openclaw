import OpenAI, { AzureOpenAI } from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { getEnvApiKey } from "../env-api-keys.js";
import type { BaseOpenAIStreamOptions } from "../provider-options.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  resolveProviderContext,
  type ProviderContext,
} from "../provider-types.js";
import { buildGuardedModelFetch } from "../transports/host-policy.js";
import type { OpenAIResponsesRequestParams } from "../transports/openai-responses-contracts.js";
import { formatResponsesJsonSseData } from "../transports/openai-responses-request-fetch.js";
import {
  resolvePromptCacheKey,
  withOpenAIErrorResponseHook,
} from "../transports/openai-transport-shared.js";
import type { SimpleStreamOptions, StreamFunction } from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { requireApiKey } from "../utils/required-api-key.js";
import { resolveAzureDeploymentNameFromMap } from "./azure-deployment-map.js";
import {
  isAzureWebIQClientRoute,
  normalizeAzureBaseUrl,
  resolveAzureResponsesConfig,
} from "./azure-openai-responses-client-compat.js";
import {
  resolveOpenAISimpleReasoningEffort,
  type OpenAIRequestReasoningEffort,
} from "./openai-request-reasoning.js";
import {
  applyCommonResponsesParams,
  convertResponsesMessages,
  createResponsesAssistantOutput,
  runResponsesStreamLifecycle,
} from "./openai-responses-shared.js";
import { buildBaseOptions } from "./simple-options.js";

const AZURE_WEB_IQ_TARGET = Symbol.for("openclaw.azureWebIQTarget");
const AZURE_TOOL_CALL_PROVIDERS = new Set(["openai", "opencode", "azure-openai-responses"]);

type AzureWebIQBinding = { [AZURE_WEB_IQ_TARGET]?: string };

interface AzureOpenAIResponsesOptions extends BaseOpenAIStreamOptions, AzureWebIQBinding {
  reasoningEffort?: OpenAIRequestReasoningEffort;
  reasoningSummary?: "auto" | "detailed" | "concise" | null;
  azureApiVersion?: string;
  azureResourceName?: string;
  azureBaseUrl?: string;
  azureDeploymentName?: string;
}

export const streamAzureOpenAIResponses: StreamFunction<
  "azure-openai-responses",
  AzureOpenAIResponsesOptions
> = (model, context, options) => {
  const stream = new AssistantMessageEventStream();
  const output = createResponsesAssistantOutput(model, "azure-openai-responses");

  const configuredDeployment = resolveAzureDeploymentNameFromMap({
    modelId: model.id,
    deploymentMap: process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP,
  });
  const deploymentName = options?.azureDeploymentName || configuredDeployment;
  let requestContext: ProviderContext | undefined;
  let resolvedRoute: ReturnType<typeof resolveAzureResponsesConfig> | undefined;
  const requestRoute = () =>
    (resolvedRoute ??= resolveAzureResponsesConfig(model.baseUrl, options));
  void runResponsesStreamLifecycle({
    stream,
    model,
    output,
    context,
    options,
    resolveRequestModel: (requestModel) => {
      const route = requestRoute();
      const { baseUrl } = route;
      const searchTarget = options?.[AZURE_WEB_IQ_TARGET];
      if (
        searchTarget !== undefined &&
        (baseUrl !== normalizeAzureBaseUrl(searchTarget) ||
          deploymentName !== configuredDeployment ||
          !isAzureWebIQClientRoute(route))
      ) {
        throw new Error(
          "Azure Responses route changed after Web IQ admission. Select a deployment on the intended resource before using hosted search.",
        );
      }
      if (
        options?.[PROVIDER_MODEL_INPUT]?.includes("audio") &&
        (!requestModel.baseUrl || baseUrl !== normalizeAzureBaseUrl(requestModel.baseUrl)) &&
        options[PROVIDER_CONTEXT_HANDOFF] &&
        options[PROVIDER_CONTEXT_HANDOFF].hasAudio?.() !== false
      ) {
        throw new Error(
          "Azure OpenAI endpoint changed after recording admission. Select the model again before sending audio.",
        );
      }
      return baseUrl === requestModel.baseUrl ? requestModel : { ...requestModel, baseUrl };
    },
    createClient: (requestModel) => {
      const apiKeyInput = options?.apiKey || getEnvApiKey(model.provider) || "";
      const apiKey = apiKeyInput.trim();
      if (!apiKey) {
        throw new Error(
          "Azure OpenAI API key is required. Set AZURE_OPENAI_API_KEY environment variable or pass it as an argument.",
        );
      }

      const headers = { ...requestModel.headers };
      if (options?.headers) {
        Object.assign(headers, options.headers);
      }
      const { baseUrl, apiVersion } = requestRoute();
      const clientOptions = {
        apiKey,
        dangerouslyAllowBrowser: true,
        defaultHeaders: headers,
        baseURL: baseUrl,
        fetch: withOpenAIErrorResponseHook(
          buildGuardedModelFetch({ ...requestModel, baseUrl }, undefined, {
            formatJsonSseData: formatResponsesJsonSseData,
          }),
          options?.onResponse,
          requestModel,
        ),
        maxRetries: 0,
      };
      return apiVersion === undefined
        ? new OpenAI(clientOptions)
        : new AzureOpenAI({ ...clientOptions, apiVersion });
    },
    buildParams: async (requestModel, replayMode) => {
      requestContext ??= options?.[PROVIDER_MODEL_INPUT]?.includes("audio")
        ? await resolveProviderContext(context, options)
        : context;
      const messages = convertResponsesMessages(
        requestModel,
        requestContext,
        AZURE_TOOL_CALL_PROVIDERS,
        {
          providerInput: options?.[PROVIDER_MODEL_INPUT],
          sessionId: options?.sessionId,
          mutableInput: Boolean(options?.onPayload),
          replayMode,
        },
      );

      const params: ResponseCreateParamsStreaming & OpenAIResponsesRequestParams = {
        model: deploymentName,
        input: messages,
        stream: true,
        prompt_cache_key: resolvePromptCacheKey(
          requestModel.compat?.supportsPromptCacheKey === false ? undefined : options,
          options?.cacheRetention ?? "short",
        ),
        store: false,
      };

      applyCommonResponsesParams(params, requestModel, context, options);

      return params;
    },
  });

  return stream;
};

export const streamSimpleAzureOpenAIResponses: StreamFunction<
  "azure-openai-responses",
  SimpleStreamOptions & AzureWebIQBinding
> = (model, context, options) => {
  const apiKey = requireApiKey(model.provider, options?.apiKey);

  const base = buildBaseOptions(model, options, apiKey);
  const authProfileId = (options as (SimpleStreamOptions & { authProfileId?: string }) | undefined)
    ?.authProfileId;
  return streamAzureOpenAIResponses(model, context, {
    ...base,
    [AZURE_WEB_IQ_TARGET]: options?.[AZURE_WEB_IQ_TARGET],
    authProfileId,
    reasoningEffort: resolveOpenAISimpleReasoningEffort(model, options?.reasoning),
  } satisfies AzureOpenAIResponsesOptions);
};

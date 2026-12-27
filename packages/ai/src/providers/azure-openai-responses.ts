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
import { buildOpenAISdkClientOptions } from "../transports/openai-transport-params.js";
import {
  resolvePromptCacheKey,
  withOpenAIErrorResponseHook,
} from "../transports/openai-transport-shared.js";
import type { Model, SimpleStreamOptions, StreamFunction } from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { requireApiKey } from "../utils/required-api-key.js";
import { resolveAzureDeploymentNameFromMap } from "./azure-deployment-map.js";
import {
  isOpenAICompatibleAzureResponsesBaseUrl,
  isTraditionalAzureOpenAIHost,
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

const DEFAULT_AZURE_API_VERSION = "v1";
const AZURE_TOOL_CALL_PROVIDERS = new Set(["openai", "opencode", "azure-openai-responses"]);

interface AzureOpenAIResponsesOptions extends BaseOpenAIStreamOptions {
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

  let requestContext: ProviderContext | undefined;
  void runResponsesStreamLifecycle({
    stream,
    model,
    output,
    context,
    options,
    resolveRequestModel: (requestModel) => {
      const { baseUrl } = resolveAzureConfig(requestModel, options);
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
      const { baseUrl, apiVersion } = resolveAzureConfig(requestModel, options);
      const clientOptions = {
        apiKey,
        dangerouslyAllowBrowser: true,
        defaultHeaders: headers,
        baseURL: baseUrl,
        fetch: withOpenAIErrorResponseHook(
          buildGuardedModelFetch({ ...requestModel, baseUrl }, options?.timeoutMs, {
            formatJsonSseData: formatResponsesJsonSseData,
          }),
          options?.onResponse,
          requestModel,
        ),
        ...buildOpenAISdkClientOptions(requestModel, options?.timeoutMs),
      };
      return isOpenAICompatibleAzureResponsesBaseUrl(baseUrl)
        ? new OpenAI(clientOptions)
        : new AzureOpenAI({ ...clientOptions, apiVersion });
    },
    buildParams: async (requestModel, replayMode) => {
      const deploymentName = options?.azureDeploymentName
        ? options.azureDeploymentName
        : resolveAzureDeploymentNameFromMap({
            modelId: model.id,
            deploymentMap: process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP,
          });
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
  SimpleStreamOptions
> = (model, context, options) => {
  const apiKey = requireApiKey(model.provider, options?.apiKey);

  const base = buildBaseOptions(model, options, apiKey);
  const authProfileId = (options as (SimpleStreamOptions & { authProfileId?: string }) | undefined)
    ?.authProfileId;
  return streamAzureOpenAIResponses(model, context, {
    ...base,
    authProfileId,
    reasoningEffort: resolveOpenAISimpleReasoningEffort(model, options?.reasoning),
  } satisfies AzureOpenAIResponsesOptions);
};

function normalizeAzureBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const url = URL.parse(trimmed);
  if (!url) {
    throw new Error(`Invalid Azure OpenAI base URL: ${baseUrl}`);
  }

  const normalizedPath = url.pathname.replace(/\/+$/, "");

  if (
    isTraditionalAzureOpenAIHost(url.hostname) &&
    (normalizedPath === "" || normalizedPath === "/" || normalizedPath === "/openai")
  ) {
    url.pathname = "/openai/v1";
    url.search = "";
  }

  return url.toString().replace(/\/+$/, "");
}

function resolveAzureConfig(
  model: Model<"azure-openai-responses">,
  options?: AzureOpenAIResponsesOptions,
): { baseUrl: string; apiVersion: string } {
  const apiVersion =
    options?.azureApiVersion || process.env.AZURE_OPENAI_API_VERSION || DEFAULT_AZURE_API_VERSION;

  const baseUrl =
    options?.azureBaseUrl?.trim() || process.env.AZURE_OPENAI_BASE_URL?.trim() || undefined;
  const resourceName = options?.azureResourceName || process.env.AZURE_OPENAI_RESOURCE_NAME;
  if (!baseUrl && resourceName && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(resourceName)) {
    throw new Error("Invalid Azure OpenAI resource name: expected a single DNS label");
  }

  const resolvedBaseUrl =
    baseUrl ||
    (resourceName ? `https://${resourceName}.openai.azure.com/openai/v1` : model.baseUrl);

  if (!resolvedBaseUrl) {
    throw new Error(
      "Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.",
    );
  }

  return {
    baseUrl: normalizeAzureBaseUrl(resolvedBaseUrl),
    apiVersion,
  };
}

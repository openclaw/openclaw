import OpenAI, { AzureOpenAI } from "openai";
import type { ModelFetchOptions } from "../host.js";
import { buildGuardedModelFetch } from "../transports/host-policy.js";
import { resolveAzureOpenAIApiVersion } from "../transports/openai-responses-replay-internal.js";
import { buildOpenAISdkClientOptions } from "../transports/openai-transport-params.js";
import {
  resolveOpenAIClientBaseUrl,
  withOpenAIErrorResponseHook,
} from "../transports/openai-transport-shared.js";
import type { Model, ModelRequestHeaders, StreamOptions } from "../types.js";
import { resolveAzureOpenAICredentialHeader } from "./azure-openai-responses-client-compat.js";
import { isCloudflareProvider, resolveCloudflareBaseUrl } from "./cloudflare.js";

export function createOpenAIProviderClient(
  model: Model<"openai-completions" | "openai-responses">,
  apiKey: string,
  headers: ModelRequestHeaders,
  optionsHeaders?: ModelRequestHeaders,
  onResponse?: StreamOptions["onResponse"],
  fetchOptions?: ModelFetchOptions,
): OpenAI {
  if (optionsHeaders) {
    Object.assign(headers, optionsHeaders);
  }

  const gatewayHeaders =
    model.provider === "cloudflare-ai-gateway"
      ? {
          ...headers,
          Authorization: headers.Authorization ?? null,
          "cf-aig-authorization": `Bearer ${apiKey}`,
        }
      : undefined;

  const baseUrl = isCloudflareProvider(model.provider)
    ? resolveCloudflareBaseUrl(model)
    : model.baseUrl;
  return new OpenAI({
    apiKey,
    baseURL: resolveOpenAIClientBaseUrl(model, baseUrl),
    dangerouslyAllowBrowser: true,
    defaultHeaders: gatewayHeaders ?? headers,
    maxRetries: 0,
    fetch: withOpenAIErrorResponseHook(
      buildGuardedModelFetch(model, undefined, {
        ...fetchOptions,
        credentialHeader: gatewayHeaders ? "cf-aig-authorization" : "authorization",
      }),
      onResponse,
      model,
    ),
  });
}

export function createOpenAIResponsesClient(
  model: Model,
  apiKey: string,
  defaultHeaders: ModelRequestHeaders,
  fetchOverride?: typeof globalThis.fetch,
) {
  return new OpenAI({
    apiKey,
    baseURL: resolveOpenAIClientBaseUrl(model),
    dangerouslyAllowBrowser: true,
    defaultHeaders,
    fetch: fetchOverride ?? buildGuardedModelFetch(model),
    ...buildOpenAISdkClientOptions(model),
  });
}

export function createAzureOpenAIClient(
  model: Model,
  apiKey: string,
  defaultHeaders: ModelRequestHeaders,
  fetchOverride?: typeof globalThis.fetch,
) {
  const baseURL = model.baseUrl.replace(/\/+$/, "");
  const clientOptions = {
    apiKey,
    dangerouslyAllowBrowser: true,
    defaultHeaders,
    baseURL,
    fetch: fetchOverride ?? buildGuardedModelFetch(model),
    ...buildOpenAISdkClientOptions(model),
  };

  if (resolveAzureOpenAICredentialHeader(baseURL) === "authorization") {
    return new OpenAI(clientOptions);
  }

  return new AzureOpenAI({
    ...clientOptions,
    apiVersion: resolveAzureOpenAIApiVersion(),
  });
}

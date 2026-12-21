import { type HttpOptions, ResourceScope } from "@google/genai";
import { omitNullRequestHeaders, type ModelRequestHeaders } from "@openclaw/llm-core";
import { getAiTransportHost, resolveAiTransportHeaderSentinels } from "../host.js";
import { buildManagedModelFetch } from "../transports/host-policy.js";
import {
  getModelRequestPolicyGuard,
  prepareFinalModelRequestJson,
} from "../transports/model-request-body.js";
import { mergeTransportHeaders } from "../transports/transport-stream-shared.js";
import type { Model } from "../types.js";

export function buildGoogleHttpOptions(
  model: Model<"google-generative-ai" | "google-vertex">,
  optionsHeaders: ModelRequestHeaders | undefined,
  profile: "generative-ai" | "vertex",
  options?: object,
): HttpOptions | undefined {
  const httpOptions: HttpOptions = {};
  const fetcher = buildManagedModelFetch(model);
  if (fetcher) {
    const finalJson = getModelRequestPolicyGuard(options)
      ? prepareFinalModelRequestJson(options)
      : undefined;
    httpOptions.fetch = finalJson
      ? async (input, init) =>
          fetcher(input, {
            ...init,
            body: typeof init?.body === "string" ? await finalJson(init.body) : init?.body,
          })
      : fetcher;
  }
  if (profile === "vertex") {
    const baseUrl = model.baseUrl.trim();
    if (baseUrl && !baseUrl.includes("{location}")) {
      httpOptions.baseUrl = baseUrl;
      httpOptions.baseUrlResourceScope = ResourceScope.COLLECTION;
      const url = URL.parse(baseUrl);
      if (
        url
          ? url.pathname.split("/").some((part) => /^v\d+(?:beta\d*)?$/.test(part))
          : /(?:^|\/)v\d+(?:beta\d*)?(?:\/|$)/.test(baseUrl)
      ) {
        httpOptions.apiVersion = "";
      }
    }
  } else if (model.baseUrl) {
    httpOptions.baseUrl = model.baseUrl;
    httpOptions.apiVersion = "";
  } else {
    httpOptions.apiVersion = "v1beta";
  }
  const headers =
    profile === "vertex"
      ? mergeTransportHeaders(model.headers, optionsHeaders)
      : getAiTransportHost().resolveProviderRequestHeaders({
          provider: model.provider,
          api: model.api,
          baseUrl: model.baseUrl,
          callerHeaders: mergeTransportHeaders(model.headers, optionsHeaders),
          precedence: "caller-wins",
          model,
        });
  if (headers) {
    httpOptions.headers = omitNullRequestHeaders(resolveAiTransportHeaderSentinels(headers));
  }
  return Object.keys(httpOptions).length > 0 ? httpOptions : undefined;
}

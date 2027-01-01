import { type HttpOptions, ResourceScope } from "@google/genai";
import { omitNullRequestHeaders, type ModelRequestHeaders } from "@openclaw/llm-core";
import { getAiTransportHost, resolveAiTransportHeaderSentinels } from "../host.js";
import { buildManagedModelFetch } from "../transports/host-policy.js";
import { mergeTransportHeaders } from "../transports/transport-stream-shared.js";
import type { Model } from "../types.js";

export function buildGoogleHttpOptions(
  model: Model<"google-generative-ai" | "google-vertex">,
  optionsHeaders: ModelRequestHeaders | undefined,
  profile: "generative-ai" | "vertex",
): HttpOptions | undefined {
  const httpOptions: HttpOptions = {};
  const fetcher = buildManagedModelFetch(model, undefined, {
    credentialHeader: "x-goog-api-key",
  });
  if (fetcher) {
    httpOptions.fetch = fetcher;
  }
  const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl.trim() : "";
  if (profile === "vertex") {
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
  } else if (baseUrl) {
    httpOptions.baseUrl = baseUrl;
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
          baseUrl,
          callerHeaders: mergeTransportHeaders(model.headers, optionsHeaders),
          precedence: "caller-wins",
          model,
        });
  if (headers) {
    httpOptions.headers = omitNullRequestHeaders(resolveAiTransportHeaderSentinels(headers));
  }
  return Object.keys(httpOptions).length > 0 ? httpOptions : undefined;
}

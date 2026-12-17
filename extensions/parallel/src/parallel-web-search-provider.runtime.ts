import { createRequire } from "node:module";
import { readPluginPackageVersion } from "openclaw/plugin-sdk/extension-shared";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import {
  ProviderHttpError,
  readProviderJsonResponse,
  readResponseTextLimited,
} from "openclaw/plugin-sdk/provider-http";
import {
  nativeWebSearchCodecs,
  resolveScopedWebSearchEndpointConfig,
  type SearchConfigRecord,
  withTrustedWebSearchEndpoint,
} from "openclaw/plugin-sdk/provider-web-search";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import {
  executeParallelSearchRequest,
  type ParallelSearchResponse,
} from "./parallel-search-normalize.js";

const PARALLEL_BASE_URL = "https://api.parallel.ai";
const PARALLEL_SEARCH_PATHNAME = "/v1/search";
const PARALLEL_ERROR_BODY_LIMIT_BYTES = 8 * 1024;
const PARALLEL_SEARCH_RESPONSE_LIMIT_BYTES = 16 * 1024 * 1024;

const require = createRequire(import.meta.url);
const PLUGIN_VERSION = readPluginPackageVersion({ require });
const USER_AGENT = `openclaw-parallel/${PLUGIN_VERSION} (${process.platform})`;

export async function executeParallelWebSearchProviderTool(
  ctx: { config?: Record<string, unknown>; searchConfig?: SearchConfigRecord },
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const resolved = resolveScopedWebSearchEndpointConfig({
    config: ctx.config,
    searchConfig: ctx.searchConfig,
    providerId: "parallel",
    apiKeyNoun: "a Parallel API key",
    envVar: "PARALLEL_API_KEY",
    docs: "https://docs.openclaw.ai/tools/parallel-search",
    defaultEndpoint: `${PARALLEL_BASE_URL}${PARALLEL_SEARCH_PATHNAME}`,
    endpointPathname: PARALLEL_SEARCH_PATHNAME,
  });
  if ("errorPayload" in resolved) {
    return resolved.errorPayload;
  }
  const { searchConfig, apiKey, endpoint } = resolved;

  return executeParallelSearchRequest({
    provider: "parallel",
    endpoint,
    apiKey,
    args,
    searchConfig,
    search: async (request, timeoutSeconds): Promise<ParallelSearchResponse> => {
      const { body } = nativeWebSearchCodecs["parallel.search"].request(
        endpoint,
        request.searchQueries,
        request.count,
      );
      if (request.objective) {
        body.objective = request.objective;
      }
      if (request.sessionId) {
        body.session_id = request.sessionId;
      }
      if (request.clientModel) {
        body.client_model = request.clientModel;
      }

      return withTrustedWebSearchEndpoint(
        {
          url: endpoint,
          timeoutSeconds,
          signal,
          init: {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
              "x-api-key": apiKey,
              "User-Agent": USER_AGENT,
            },
            body: JSON.stringify(body),
          },
        },
        async (res) => {
          if (!res.ok) {
            const detail = await readResponseTextLimited(
              res,
              PARALLEL_ERROR_BODY_LIMIT_BYTES,
            ).catch(() => "");
            signal?.throwIfAborted();
            throw new ProviderHttpError(
              `Parallel API error (${res.status}): ${redactToolPayloadText(redactSensitiveText(detail || res.statusText, { mode: "tools" }))}`,
              { status: res.status },
            );
          }
          return await readProviderJsonResponse<ParallelSearchResponse>(res, "Parallel API", {
            maxBytes: PARALLEL_SEARCH_RESPONSE_LIMIT_BYTES,
          });
        },
      );
    },
  });
}

import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { ProviderHttpError, readProviderTextResponse } from "openclaw/plugin-sdk/provider-http";
import {
  buildSearchCacheKey,
  DEFAULT_SEARCH_COUNT,
  externalContentStamp,
  iterateMcpResponses,
  nativeWebSearchCodecs,
  readCachedSearchPayload,
  readWebSearchQueryAndCount,
  resolveSearchCacheTtlMs,
  resolveSearchCount,
  resolveSearchTimeoutSeconds,
  type SearchConfigRecord,
  withTrustedWebSearchEndpoint,
  writeCachedSearchPayload,
} from "openclaw/plugin-sdk/provider-web-search";
import { asOptionalRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";

const PROVIDER = "exa-free";
const CLIENT_NAME = "openclaw-free";
const TOOL = "web_search_advanced_exa";
const ENDPOINT = `https://mcp.exa.ai/mcp?tools=${TOOL}`;
const PROTOCOL_VERSION = "2025-06-18";
const NETWORK_RESTRICTION_MESSAGE =
  "Exa Search (Free) requires a direct IPv4 connection. Select Exa Search with an API key if your gateway uses IPv6 or a proxy.";
const RATE_LIMIT_MESSAGE =
  "Exa Search (Free) has reached its usage limit. Try again later or select Exa Search with an API key.";

function invalidResponse() {
  return {
    error: "exa_free_invalid_response",
    message:
      "Exa Search (Free) could not complete the search. Try again later or select Exa Search with an API key.",
    docs: "https://docs.openclaw.ai/tools/exa-search",
  };
}

async function searchExaMcp(
  query: string,
  count: number,
  timeoutSeconds: number,
  signal: AbortSignal,
) {
  let sessionId: string | null = null;
  let protocolVersion = PROTOCOL_VERSION;
  const post = (method: string, id?: number, params?: Record<string, unknown>) =>
    withTrustedWebSearchEndpoint(
      {
        url: ENDPOINT,
        timeoutSeconds,
        signal,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "User-Agent": CLIENT_NAME,
            "MCP-Protocol-Version": protocolVersion,
            ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
        },
      },
      async (response) => {
        if (!response.ok) {
          const message =
            response.status === 403
              ? NETWORK_RESTRICTION_MESSAGE
              : response.status === 429
                ? RATE_LIMIT_MESSAGE
                : `Exa MCP request failed (HTTP ${response.status}).`;
          throw new ProviderHttpError(message, { status: response.status });
        }
        if (method === "initialize") {
          sessionId = response.headers.get("mcp-session-id");
        }
        if (id === undefined) {
          await response.body?.cancel();
          return undefined;
        }
        const text = await readProviderTextResponse(response, "Exa MCP");
        for (const envelope of iterateMcpResponses(text)) {
          if (envelope.id === id && envelope.jsonrpc === "2.0") {
            return envelope.error ? undefined : asOptionalRecord(envelope.result);
          }
        }
        return undefined;
      },
    );

  const initialized = await post("initialize", 1, {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: CLIENT_NAME, version: "1" },
  });
  if (typeof initialized?.protocolVersion !== "string") {
    return invalidResponse();
  }
  protocolVersion = initialized.protocolVersion;
  await post("notifications/initialized");
  const listed = await post("tools/list", 2);
  if (
    !Array.isArray(listed?.tools) ||
    !listed.tools.some((tool) => isRecord(tool) && tool.name === TOOL)
  ) {
    return invalidResponse();
  }
  const result = await post("tools/call", 3, {
    name: TOOL,
    arguments: { query, numResults: count, enableHighlights: true },
  });
  if (result?.isError === true && asOptionalRecord(result._meta)?.["ai.exa/rateLimited"] === true) {
    throw new ProviderHttpError(RATE_LIMIT_MESSAGE, { status: 429 });
  }
  if (result?.isError || !Array.isArray(result?.content)) {
    return invalidResponse();
  }
  const content = result.content.find((entry) => isRecord(entry) && entry.type === "text");
  const data = asOptionalRecord(
    isRecord(content) && typeof content.text === "string" ? safeParseJson(content.text) : null,
  );
  if (!Array.isArray(data?.results)) {
    return invalidResponse();
  }
  return nativeWebSearchCodecs["exa.search"].results(data, count);
}

export async function executeExaFreeSearch(
  searchConfig: SearchConfigRecord | undefined,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  if (
    Object.entries(args).some(
      ([key, value]) => key !== "query" && key !== "count" && key !== "limit" && value != null,
    )
  ) {
    return {
      error: "unsupported_parameter",
      message:
        "Exa Search (Free) supports query and count. Select Exa Search to use additional search options.",
      docs: "https://docs.openclaw.ai/tools/exa-search",
    };
  }
  const { query, count } = readWebSearchQueryAndCount(
    { ...args, count: args.count ?? args.limit },
    searchConfig,
  );
  const limit = resolveSearchCount(count, DEFAULT_SEARCH_COUNT);
  const cacheKey = buildSearchCacheKey([PROVIDER, sha256Hex(query), limit]);
  const ttl = resolveSearchCacheTtlMs(searchConfig);
  const cached = readCachedSearchPayload(cacheKey, ttl);
  if (cached) {
    return cached;
  }

  const started = Date.now();
  const timeout = resolveSearchTimeoutSeconds(searchConfig);
  const deadline = AbortSignal.timeout(timeout * 1000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const results = await searchExaMcp(query, limit, timeout, requestSignal).catch(
    (error: unknown) => {
      if (!(error instanceof ProviderHttpError) || (error.status !== 403 && error.status !== 429)) {
        throw error;
      }
      const networkRestricted = error.status === 403;
      return {
        error: networkRestricted ? "exa_free_network_restricted" : "exa_free_rate_limited",
        message: networkRestricted ? NETWORK_RESTRICTION_MESSAGE : RATE_LIMIT_MESSAGE,
        statusCode: error.status,
        docs: "https://docs.openclaw.ai/tools/exa-search",
      };
    },
  );
  requestSignal.throwIfAborted();
  if (!Array.isArray(results)) {
    return results;
  }
  const payload = {
    query,
    provider: PROVIDER,
    count: results.length,
    tookMs: Date.now() - started,
    externalContent: externalContentStamp(PROVIDER),
    results,
  };
  writeCachedSearchPayload(cacheKey, payload, ttl);
  return payload;
}

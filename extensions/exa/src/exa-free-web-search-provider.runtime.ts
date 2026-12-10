import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { ProviderHttpError, readProviderTextResponse } from "openclaw/plugin-sdk/provider-http";
import {
  buildSearchCacheKey,
  DEFAULT_SEARCH_COUNT,
  externalContentStamp,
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
const RATE_LIMIT_MESSAGE =
  "Exa Search (Free) has reached its usage limit. Try again later or select Exa Search with an API key.";

function readMcpResult(text: string, contentType: string | null, id: number) {
  const messages = contentType?.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/u).map((event) =>
        event
          .split(/\r?\n/u)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n"),
      )
    : [text];
  for (const message of messages) {
    const envelope = asOptionalRecord(safeParseJson(message));
    if (envelope?.jsonrpc === "2.0" && envelope.id === id) {
      const result = asOptionalRecord(envelope.result);
      if (result && !envelope.error) {
        return result;
      }
      throw new Error("Exa MCP reported a request error.");
    }
  }
  throw new Error("Exa MCP returned an invalid response.");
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
              ? "Exa Search (Free) requires a direct IPv4 connection. Select Exa Search with an API key if your gateway uses IPv6 or a proxy."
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
        return readMcpResult(text, response.headers.get("content-type"), id);
      },
    );

  const initialized = await post("initialize", 1, {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: CLIENT_NAME, version: "1" },
  });
  if (typeof initialized?.protocolVersion !== "string") {
    throw new Error("Exa MCP did not negotiate a protocol version.");
  }
  protocolVersion = initialized.protocolVersion;
  await post("notifications/initialized");
  const listed = await post("tools/list", 2);
  if (
    !Array.isArray(listed?.tools) ||
    !listed.tools.some((tool) => isRecord(tool) && tool.name === TOOL)
  ) {
    throw new Error("Exa MCP did not offer web search.");
  }
  const result = await post("tools/call", 3, {
    name: TOOL,
    arguments: { query, numResults: count, enableHighlights: true },
  });
  if (result?.isError === true && asOptionalRecord(result._meta)?.["ai.exa/rateLimited"] === true) {
    throw new ProviderHttpError(RATE_LIMIT_MESSAGE, { status: 429 });
  }
  if (result?.isError || !Array.isArray(result?.content)) {
    throw new Error("Exa MCP could not complete the search.");
  }
  const content = result.content.find((entry) => isRecord(entry) && entry.type === "text");
  const data = asOptionalRecord(
    isRecord(content) && typeof content.text === "string" ? safeParseJson(content.text) : null,
  );
  if (!Array.isArray(data?.results)) {
    throw new Error("Exa MCP returned invalid search results.");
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
    Object.entries(args).some(([key, value]) => key !== "query" && key !== "count" && value != null)
  ) {
    return {
      error: "unsupported_parameter",
      message:
        "Exa Search (Free) supports query and count. Select Exa Search to use additional search options.",
      docs: "https://docs.openclaw.ai/tools/exa-search",
    };
  }
  const { query, count } = readWebSearchQueryAndCount(args, searchConfig);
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
  const results = await searchExaMcp(query, limit, timeout, requestSignal);
  requestSignal.throwIfAborted();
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

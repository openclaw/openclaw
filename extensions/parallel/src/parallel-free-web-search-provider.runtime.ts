import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readPluginPackageVersion } from "openclaw/plugin-sdk/extension-shared";
import {
  ProviderHttpError,
  readProviderTextResponse,
  readResponseTextLimited,
} from "openclaw/plugin-sdk/provider-http";
import {
  mergeScopedSearchConfig,
  resolveProviderWebSearchPluginConfig,
  type SearchConfigRecord,
  withTrustedWebSearchEndpoint,
} from "openclaw/plugin-sdk/provider-web-search";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson, truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { executeParallelSearchRequest } from "./parallel-search-normalize.js";

const PARALLEL_MCP_SEARCH_URL = "https://search.parallel.ai/mcp";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const PARALLEL_MCP_ERROR_BODY_LIMIT_BYTES = 8 * 1024;

const require = createRequire(import.meta.url);
const PLUGIN_VERSION = readPluginPackageVersion({ require });
const USER_AGENT = `openclaw-parallel/${PLUGIN_VERSION} (${process.platform})`;

type JsonRpcMessage = Record<string, unknown>;

function selectMcpEnvelope(text: string, requestId: string): JsonRpcMessage {
  let envelope: JsonRpcMessage = {};
  const selectMessage = (message: unknown): boolean => {
    if (!isRecord(message) || !("result" in message || "error" in message)) {
      return false;
    }
    envelope = message;
    return message.id === requestId;
  };
  const selectPayload = (json: string): boolean => {
    const payload = safeParseJson<unknown>(json);
    return Array.isArray(payload) ? payload.some(selectMessage) : selectMessage(payload);
  };

  const body = text.trim();
  if (!body) {
    return envelope;
  }
  if (body.startsWith("{") || body.startsWith("[")) {
    selectPayload(body);
    return envelope;
  }

  let dataLines: string[] = [];
  const flush = (): boolean => {
    if (dataLines.length === 0) {
      return false;
    }
    const matched = selectPayload(dataLines.join("\n"));
    dataLines = [];
    return matched;
  };

  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    } else if (line.trim() === "" && flush()) {
      return envelope;
    }
  }
  flush();
  return envelope;
}

function extractMcpToolPayload(envelope: JsonRpcMessage): Record<string, unknown> {
  if ("error" in envelope) {
    throw new Error(
      `Parallel MCP error: ${truncateUtf16Safe(JSON.stringify(envelope.error), 500)}`,
    );
  }
  const result = isRecord(envelope.result) ? envelope.result : {};
  if (result.isError) {
    throw new Error(`Parallel MCP tool error: ${truncateUtf16Safe(JSON.stringify(result), 500)}`);
  }
  if (isRecord(result.structuredContent)) {
    return result.structuredContent;
  }
  const content = Array.isArray(result.content) ? result.content : [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text) {
      const parsed = safeParseJson<unknown>(block.text);
      if (isRecord(parsed)) {
        return parsed;
      }
    }
  }
  throw new Error(
    `Parallel MCP returned no parseable content: ${truncateUtf16Safe(JSON.stringify(result), 500)}`,
  );
}

export async function executeParallelFreeWebSearchProviderTool(
  ctx: { config?: Record<string, unknown>; searchConfig?: SearchConfigRecord },
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const searchConfig = mergeScopedSearchConfig(
    ctx.searchConfig,
    "parallel-free",
    resolveProviderWebSearchPluginConfig(ctx.config, "parallel-free"),
  ) as SearchConfigRecord | undefined;

  return executeParallelSearchRequest({
    provider: "parallel-free",
    endpoint: PARALLEL_MCP_SEARCH_URL,
    args,
    searchConfig,
    search: async (request, timeoutSeconds) => {
      const postMcp = (params: {
        body: JsonRpcMessage & { method: string };
        sessionId?: string;
        protocolVersion?: string;
      }) =>
        withTrustedWebSearchEndpoint(
          {
            url: PARALLEL_MCP_SEARCH_URL,
            timeoutSeconds,
            signal,
            init: {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
                Accept: "application/json, text/event-stream",
                ...(params.sessionId ? { "Mcp-Session-Id": params.sessionId } : {}),
                ...(params.protocolVersion
                  ? { "MCP-Protocol-Version": params.protocolVersion }
                  : {}),
              },
              body: JSON.stringify(params.body),
            },
          },
          async (response) => {
            if (!response.ok) {
              const detail = await readResponseTextLimited(
                response,
                PARALLEL_MCP_ERROR_BODY_LIMIT_BYTES,
              );
              throw new ProviderHttpError(
                `Parallel MCP ${params.body.method} failed (${response.status}): ${detail || response.statusText}`,
                { status: response.status },
              );
            }
            return {
              text: await readProviderTextResponse(response, "Parallel MCP"),
              sessionIdHeader: response.headers.get("mcp-session-id"),
            };
          },
        );

      const sessionId = request.sessionId?.trim() || randomUUID();
      const searchArgs: Record<string, unknown> = {
        objective: request.objective ?? request.searchQueries.join(" "),
        search_queries: request.searchQueries,
        session_id: sessionId,
      };
      if (request.clientModel) {
        searchArgs.model_name = request.clientModel;
      }

      const initId = randomUUID();
      const init = await postMcp({
        body: {
          jsonrpc: "2.0",
          id: initId,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "openclaw-parallel", version: PLUGIN_VERSION },
          },
        },
      });
      const mcpSessionId = init.sessionIdHeader ?? undefined;
      const initEnvelope = selectMcpEnvelope(init.text, initId);
      const negotiatedVersion =
        (isRecord(initEnvelope.result) && typeof initEnvelope.result.protocolVersion === "string"
          ? initEnvelope.result.protocolVersion
          : undefined) ?? MCP_PROTOCOL_VERSION;

      await postMcp({
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
        sessionId: mcpSessionId,
        protocolVersion: negotiatedVersion,
      });
      const callId = randomUUID();
      const call = await postMcp({
        body: {
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: { name: "web_search", arguments: searchArgs },
        },
        sessionId: mcpSessionId,
        protocolVersion: negotiatedVersion,
      });
      const payload = extractMcpToolPayload(selectMcpEnvelope(call.text, callId));
      const allResults = Array.isArray(payload.results) ? payload.results : [];
      const results = allResults.slice(0, Math.max(request.count, 1));

      return {
        search_id: typeof payload.search_id === "string" ? payload.search_id : undefined,
        session_id: sessionId,
        results,
        warnings: payload.warnings,
        usage: payload.usage,
      };
    },
  });
}

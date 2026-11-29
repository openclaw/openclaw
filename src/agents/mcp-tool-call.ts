import type {
  CallToolRequestParams,
  Client,
  RequestOptions,
  Tool,
} from "@modelcontextprotocol/client";
import { mcpCallToolResultSchema } from "./mcp-sdk-compatibility.js";

export function requestMcpToolCall(
  client: Client,
  params: CallToolRequestParams,
  inputSchema: Tool["inputSchema"] | undefined,
  options: RequestOptions,
) {
  // A 2026-07-28 HTTP server rejects a call whose `x-mcp-header` arguments are not repeated as
  // request headers, and the SDK only does that in `callTool`.
  if (
    inputSchema &&
    client.getProtocolEra() === "modern" &&
    JSON.stringify(inputSchema).includes('"x-mcp-header"')
  ) {
    return client.callTool(params, {
      ...options,
      toolDefinition: { name: params.name, inputSchema },
    });
  }
  return client.request({ method: "tools/call", params }, mcpCallToolResultSchema, options);
}

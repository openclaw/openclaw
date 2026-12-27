import type {
  McpOAuthMetadataReader,
  McpOAuthSessionOverrides,
} from "../agents/mcp-oauth-session-admission.js";
import { formatErrorMessage } from "../infra/errors.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";

export type McpOAuthSessionContext = {
  sessionRowProjectionOwner?: object;
  ensureSessionRowProjection?: () => Promise<void>;
  logGateway: { warn(message: string): void };
};

export function createGatewayMcpOAuthMetadataReader(): McpOAuthMetadataReader {
  const wasPublished = getProcessGatewayPluginMetadataSnapshot() !== undefined;
  return () => {
    const metadata = getProcessGatewayPluginMetadataSnapshot();
    if (!metadata && wasPublished) {
      throw new Error("Gateway plugin metadata is unavailable.");
    }
    return metadata;
  };
}

export function createMcpOAuthSessionOverrides(
  readContext: () => McpOAuthSessionContext | undefined,
): McpOAuthSessionOverrides {
  return {
    async prepare({ agentId, sessionKey }) {
      const context = readContext();
      try {
        await context?.ensureSessionRowProjection?.();
        const projection = getSessionRowProjection(context);
        if (!projection) {
          return false;
        }
        const query = { agentId, key: sessionKey };
        return await projection.withPreparedExactRows(
          () => [query],
          () => projection.sharingTarget(query) !== null || projection.isConfirmedAbsent(query),
        );
      } catch (error) {
        context?.logGateway.warn(
          `MCP sign-in could not read its chat session: ${formatErrorMessage(error)}`,
        );
        return false;
      }
    },
    read({ agentId, sessionKey }) {
      return getSessionRowProjection(readContext())?.sharingTarget({ agentId, key: sessionKey })
        ?.entry.toolOverrides?.mcpServers;
    },
  };
}

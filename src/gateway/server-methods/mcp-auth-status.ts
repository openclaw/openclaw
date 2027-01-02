import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  type McpAuthStatusResult,
  validateMcpAuthStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { operatorMcpOAuthIdentity } from "../../agents/mcp-oauth-identity.js";
import { resolveOperatorMcpOAuthConnection } from "../../plugins/mcp-auth-status.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const mcpAuthStatusHandlers: GatewayRequestHandlers = {
  "mcp.authStatus": defineValidatedGatewayHandler(
    "mcp.authStatus",
    validateMcpAuthStatusParams,
    async ({ client, context, respond }) => {
      const config = context.getRuntimeConfig();
      const identities = Object.keys(config.mcp?.servers ?? {}).flatMap((serverName) => {
        const connection = resolveOperatorMcpOAuthConnection({ config, serverName });
        if (!connection) {
          return [];
        }
        const { url, oauth } = connection.config;
        return [{ ...operatorMcpOAuthIdentity(serverName, url), oauth }];
      });
      if (identities.length === 0) {
        respond(true, { servers: [] });
        return;
      }
      const { readMcpOAuthCredentialsStatuses } = await import("../../agents/mcp-oauth.js");
      const statuses = await readMcpOAuthCredentialsStatuses(identities);
      const showsMissingScopes = hasGatewayClientCap(
        client?.connect.caps,
        GATEWAY_CLIENT_CAPS.MCP_AUTH_MISSING_SCOPES,
      );
      let recheckAt = Infinity;
      const servers = identities.map(({ serverName }, index) => {
        const status = expectDefined(statuses[index], "shared MCP OAuth status");
        if (status.state === "authorized" && status.recheckAt !== undefined) {
          recheckAt = Math.min(recheckAt, status.recheckAt);
        }
        return showsMissingScopes && status.state === "authorized" && status.missingAllowedScopes
          ? { serverName, state: status.state, missingAllowedScopes: true }
          : { serverName, state: status.state };
      });
      respond(true, {
        servers,
        ...(Number.isFinite(recheckAt)
          ? { recheckAfterMs: Math.max(1, Math.ceil(recheckAt - Date.now())) }
          : {}),
      } satisfies McpAuthStatusResult);
    },
    () => errorShape(ErrorCodes.UNAVAILABLE, "Could not read saved MCP sign-in status."),
  ),
};

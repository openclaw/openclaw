import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  ErrorCodes,
  errorShape,
  type McpAuthStatusResult,
  validateMcpAuthStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { operatorMcpOAuthIdentity } from "../../agents/mcp-oauth-identity.js";
import { resolveMcpOAuthLinkRedirectUrl } from "../../agents/mcp-oauth-link-redirect.js";
import { resolveOperatorMcpOAuthConnection } from "../../plugins/mcp-auth-status.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const mcpAuthStatusHandlers: GatewayRequestHandlers = {
  "mcp.authStatus": defineValidatedGatewayHandler(
    "mcp.authStatus",
    validateMcpAuthStatusParams,
    async ({ context, respond }) => {
      // Settings → MCP lists explicit config, which overrides plugin declarations by name.
      const config = context.getRuntimeConfig();
      const linkRedirectUrl = resolveMcpOAuthLinkRedirectUrl(config);
      const identities = Object.keys(config.mcp?.servers ?? {}).flatMap((serverName) => {
        const connection = resolveOperatorMcpOAuthConnection({ config, serverName });
        if (!connection) {
          return [];
        }
        const { url, oauth } = connection.config;
        return [{ ...operatorMcpOAuthIdentity(serverName, url), oauth }];
      });
      if (identities.length === 0) {
        respond(true, { servers: [], linkRedirectUrl } satisfies McpAuthStatusResult);
        return;
      }
      const { readMcpOAuthCredentialsStatuses } = await import("../../agents/mcp-oauth.js");
      const statuses = await readMcpOAuthCredentialsStatuses(identities);
      let recheckAt = Infinity;
      const servers = identities.map(({ serverName }, index) => {
        const status = expectDefined(statuses[index], "shared MCP OAuth status");
        if (status.state === "authorized" && status.recheckAt !== undefined) {
          recheckAt = Math.min(recheckAt, status.recheckAt);
        }
        return { serverName, state: status.state };
      });
      respond(true, {
        servers,
        linkRedirectUrl,
        ...(Number.isFinite(recheckAt)
          ? { recheckAfterMs: Math.max(1, Math.ceil(recheckAt - Date.now())) }
          : {}),
      } satisfies McpAuthStatusResult);
    },
    () => errorShape(ErrorCodes.UNAVAILABLE, "Could not read saved MCP sign-in status."),
  ),
};

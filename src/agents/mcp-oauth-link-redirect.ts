import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import { resolveGatewayPort } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export const MCP_OAUTH_LINK_CALLBACK_PATH = "/oauth/mcp/callback";

export function resolveMcpOAuthLinkRedirectUrl(cfg: OpenClawConfig): string {
  return `${resolveGatewayPublicOrigin(cfg) ?? `http://127.0.0.1:${resolveGatewayPort(cfg)}`}${MCP_OAUTH_LINK_CALLBACK_PATH}`;
}

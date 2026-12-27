import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type * as ws from "ws";

export function discordGatewayWebSocketOptions(
  cfg?: OpenClawConfig,
): ws.ClientOptions & { closeTimeout: number } {
  return {
    maxPayload: 16 * 1024 * 1024,
    closeTimeout: resolveTimeoutMs("plugin.discord.gateway-close", 30_000, cfg),
    handshakeTimeout: resolveTimeoutMs("plugin.discord.gateway-handshake", 30_000, cfg),
  };
}

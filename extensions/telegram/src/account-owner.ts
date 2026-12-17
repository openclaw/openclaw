import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";

export function resolveTelegramAccountOwnerAgentId(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  defaultAgentId?: string;
}): string {
  const { cfg, accountId } = params;
  // Account bindings own the shared cache. A selected topic can also be the only
  // route in a multi-agent account, so use that agent only for an unbound account.
  return resolveAgentRoute({
    cfg,
    channel: "telegram",
    accountId,
    defaultAgentId: params.defaultAgentId,
  }).agentId;
}

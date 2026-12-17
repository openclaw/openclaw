import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";

export function isAgentSelectionRequired(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "AGENT_SELECTION_REQUIRED";
}

export function resolveTelegramAccountOwnerAgentId(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  defaultAgentId?: string;
}): string {
  const account = { cfg: params.cfg, channel: "telegram", accountId: params.accountId };
  // Writers without a topic use the account route, including its system agent.
  // A topic agent is a last resort only when that route has no owner.
  try {
    return resolveAgentRoute(account).agentId;
  } catch (error) {
    if (!params.defaultAgentId || !isAgentSelectionRequired(error)) {
      throw error;
    }
    return resolveAgentRoute({ ...account, defaultAgentId: params.defaultAgentId }).agentId;
  }
}

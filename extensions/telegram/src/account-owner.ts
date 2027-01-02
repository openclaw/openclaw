import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { normalizeAccountId, resolveAgentRoute } from "openclaw/plugin-sdk/routing";

const RUNNING_ACCOUNT_OWNERS_KEY = Symbol.for("openclaw.telegram.runningAccountOwners");

function runningAccountOwners() {
  return resolveGlobalMap<string, { agentId: string }>(RUNNING_ACCOUNT_OWNERS_KEY);
}

export function isAgentSelectionRequired(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "AGENT_SELECTION_REQUIRED";
}

/**
 * Records the owner an account was started with until the returned release runs. Only a sole agent
 * without a binding owns an account implicitly; an explicit owner always comes from live config.
 */
export function registerRunningTelegramAccountOwner(cfg: OpenClawConfig, accountId: string) {
  const owners = runningAccountOwners();
  const key = normalizeAccountId(accountId);
  owners.delete(key);
  const [agentId, ...others] = listAgentIds(cfg);
  if (
    !agentId ||
    others.length > 0 ||
    resolveAgentRoute({ cfg, channel: "telegram", accountId }).matchedBy !== "default"
  ) {
    return () => {};
  }
  const registration = { agentId };
  owners.set(key, registration);
  return () => {
    if (owners.get(key) === registration) {
      owners.delete(key);
    }
  };
}

/**
 * Agent roster edits hot-apply without restarting the account, so live config can stop selecting
 * its owner. Keep the running owner only then; a removed agent is never restored, and an explicit
 * binding ends the implicit ownership for good.
 */
export function resolveTelegramAccountOwnerAgentId(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): string {
  const { cfg, accountId } = params;
  const owners = runningAccountOwners();
  const key = normalizeAccountId(accountId);
  try {
    const route = resolveAgentRoute({ cfg, channel: "telegram", accountId });
    if (route.matchedBy !== "default") {
      owners.delete(key);
    }
    return route.agentId;
  } catch (error) {
    const running = owners.get(key)?.agentId;
    if (!running || !isAgentSelectionRequired(error) || !listAgentIds(cfg).includes(running)) {
      throw error;
    }
    return running;
  }
}

import { listRouteBindings } from "../config/bindings.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { hasActivePluginClaimOwner } from "../plugins/hook-runner-global.js";
import { resolveNormalizedRouteBindingMatch } from "../routing/binding-scope.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getChannelPlugin } from "./plugins/registry.js";

/** An account owned by another agent. Only its captured conversation grants permit posting. */
export type TelegramPostingRestriction = {
  accountId: string;
  conversations?: Record<string, boolean>;
};

export async function captureTelegramPostingRestrictions(
  cfg: OpenClawConfig,
  agentId: string,
): Promise<TelegramPostingRestriction[] | undefined> {
  const own = new Set<string>();
  const other = new Set<string>();
  const agent = normalizeAgentId(agentId);
  for (const binding of listRouteBindings(cfg)) {
    const { peer, guildId, teamId, roles } = binding.match;
    if (peer || guildId || teamId || roles?.length) {
      continue;
    }
    const match = resolveNormalizedRouteBindingMatch(binding, {
      includeImplicitDefaultAccount: true,
    });
    if (match?.channelId === "telegram") {
      (match.agentId === agent ? own : other).add(match.accountId);
    }
  }
  for (const accountId of own) {
    other.delete(accountId);
  }
  if (!other.size) {
    return undefined;
  }
  const capture = getChannelPlugin("telegram")?.messaging?.captureBoundConversationPermissions;
  return Promise.all(
    Array.from(other, async (accountId) => {
      try {
        const conversations = await capture?.({
          cfg,
          agentId: agent,
          accountId,
          hasActivePluginClaimOwner,
        });
        if (conversations && Object.values(conversations).includes(true)) {
          return { accountId, conversations };
        }
      } catch (error) {
        // Unavailable bindings limit this bot. The job can still use its own accounts.
        logWarn(
          `cron: Could not capture Telegram bindings for account "${accountId}": ${formatErrorMessage(error)}`,
        );
      }
      return { accountId };
    }),
  );
}

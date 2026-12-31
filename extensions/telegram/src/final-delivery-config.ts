import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveTelegramAccount, resolveTelegramAccountConfig } from "./accounts.js";

/** Preserve the inbound bot, including credentials resolved outside the config snapshot. */
export function prepareTelegramFinalDeliveryConfig(
  cfg: OpenClawConfig,
  accountId: string,
  admittedToken: string,
): OpenClawConfig {
  const token = admittedToken.trim();
  const account = resolveTelegramAccount({ cfg, accountId });
  if (
    !token ||
    !account.enabled ||
    account.accountId !== normalizeAccountId(accountId) ||
    account.token.trim() !== token
  ) {
    const message = "The Telegram reply sender changed during this turn; delivery was not started.";
    throw new PlatformMessageNotDispatchedError(message, {
      cause: new Error(message),
      retryable: false,
    });
  }
  const telegram = cfg.channels?.telegram;
  const accounts = telegram?.accounts;
  const key =
    accounts && Object.hasOwn(accounts, account.accountId)
      ? account.accountId
      : (Object.keys(accounts ?? {}).find(
          (candidateKey) => normalizeAccountId(candidateKey) === account.accountId,
        ) ?? account.accountId);
  // Resolve once, then pin that exact credential for every part of this send.
  // A token file or environment change during async preparation cannot select another bot.
  return {
    ...cfg,
    channels: {
      ...cfg.channels,
      telegram: {
        ...telegram,
        accounts: {
          ...accounts,
          [key]: {
            ...resolveTelegramAccountConfig(cfg, account.accountId),
            tokenFile: undefined,
            botToken: token,
          },
        },
      },
    },
  };
}

function isAgentSelectionRequired(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "AGENT_SELECTION_REQUIRED";
}

/**
 * Agent roster edits hot-apply without restarting the account, so live config can stop selecting
 * the owner that the running account was started with. Keep that owner for the final send;
 * an owner the config still selects wins, and a removed agent is never restored.
 */
export function pinTelegramFinalDeliveryOwner(
  cfg: OpenClawConfig,
  accountId: string,
  ownerAgentId: string | undefined,
): OpenClawConfig {
  try {
    resolveTelegramAccountOwnerAgentId({ cfg, accountId });
    return cfg;
  } catch (error) {
    if (
      !isAgentSelectionRequired(error) ||
      !ownerAgentId ||
      !listAgentIds(cfg).includes(ownerAgentId)
    ) {
      // The send owner reports the original selection error.
      return cfg;
    }
  }
  return {
    ...cfg,
    bindings: [
      ...(cfg.bindings ?? []),
      { agentId: ownerAgentId, match: { channel: "telegram", accountId } },
    ],
  };
}

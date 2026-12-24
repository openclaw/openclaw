import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { inspectTelegramAccount } from "./account-inspect.js";
import { releaseAccountThrottler } from "./account-throttler.js";
import { listTelegramAccountIds } from "./accounts.js";
import { releaseStoppedTelegramPollingLease } from "./polling-lease.js";
import { getOptionalTelegramRuntime } from "./runtime.js";

function readAvailableTelegramToken(cfg: OpenClawConfig, accountId: string): string {
  return inspectTelegramAccount({ cfg, accountId }).token.trim();
}

function telegramTokenMayBeInUse(
  cfg: OpenClawConfig,
  token: string,
  excludeAccountId?: string,
): boolean {
  const excluded =
    excludeAccountId === undefined ? undefined : normalizeOptionalAccountId(excludeAccountId);
  return listTelegramAccountIds(cfg).some((accountId) => {
    if (accountId === excluded) {
      return false;
    }
    const account = inspectTelegramAccount({ cfg, accountId });
    return (
      account.token.trim() === token ||
      (account.enabled && account.tokenStatus === "configured_unavailable")
    );
  });
}

async function releaseRetiredTelegramAccountThrottler(
  token: string,
  cfg?: OpenClawConfig,
  excludeAccountId?: string,
): Promise<boolean> {
  const resolvedCfg =
    cfg ??
    // SAFETY: the runtime snapshot is a read-only view of the same config shape.
    (getOptionalTelegramRuntime()?.config.current?.() as OpenClawConfig);
  if (!token || !resolvedCfg) {
    return false;
  }
  if (telegramTokenMayBeInUse(resolvedCfg, token, excludeAccountId)) {
    return false;
  }
  return releaseAccountThrottler(token);
}

export async function releaseRotatedTelegramAccountThrottler(
  prevCfg: OpenClawConfig,
  nextCfg: OpenClawConfig,
  accountId: string,
): Promise<boolean> {
  const previousToken = readAvailableTelegramToken(prevCfg, accountId);
  const nextToken = readAvailableTelegramToken(nextCfg, accountId);
  if (previousToken === nextToken) {
    return false;
  }
  await releaseRetiredTelegramAccountThrottler(previousToken, nextCfg);
  return true;
}

export async function releaseRemovedTelegramAccountThrottler(
  prevCfg: OpenClawConfig,
  accountId: string,
): Promise<boolean> {
  const token = readAvailableTelegramToken(prevCfg, accountId);
  return releaseRetiredTelegramAccountThrottler(token, prevCfg, accountId);
}

export async function releaseStoppedTelegramAccountResources(params: {
  token: string;
  accountId: string;
  log?: { info?: (message: string) => void };
}): Promise<void> {
  const released = await releaseStoppedTelegramPollingLease({
    token: params.token,
    accountId: params.accountId,
  });
  if (released) {
    params.log?.info?.(`[${params.accountId}] released stopped Telegram polling lease`);
  }
  const releasedThrottler = await releaseRetiredTelegramAccountThrottler(params.token);
  if (releasedThrottler) {
    params.log?.info?.(`[${params.accountId}] released retired Telegram account throttler`);
  }
}

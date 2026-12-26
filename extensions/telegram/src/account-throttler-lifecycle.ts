import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { readTelegramAccount } from "./account-inspect.js";
import { releaseAccountThrottler } from "./account-throttler.js";
import { listTelegramAccountIds, resolveTelegramAccount } from "./accounts.js";
import { releaseStoppedTelegramPollingLease } from "./polling-lease.js";
import { getOptionalTelegramRuntime } from "./runtime.js";

function readSourceToken(cfg: OpenClawConfig, accountId: string): string {
  return readTelegramAccount({ cfg, accountId }).token.trim();
}

function sourceTokenMayBeInUse(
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
    const account = readTelegramAccount({ cfg, accountId });
    return (
      account.token.trim() === token ||
      (account.enabled && account.tokenStatus === "configured_unavailable")
    );
  });
}

async function releaseSourceAccountThrottler(
  token: string,
  cfg: OpenClawConfig,
  excludeAccountId?: string,
): Promise<boolean> {
  if (!token || sourceTokenMayBeInUse(cfg, token, excludeAccountId)) {
    return false;
  }
  return releaseAccountThrottler(token);
}

async function releaseRetiredTelegramAccountThrottler(token: string): Promise<boolean> {
  // SAFETY: the runtime snapshot is a read-only view of the same config shape.
  const cfg = getOptionalTelegramRuntime()?.config.current?.() as OpenClawConfig;
  if (
    !token ||
    !cfg ||
    listTelegramAccountIds(cfg).some(
      (accountId) => resolveTelegramAccount({ cfg, accountId }).token.trim() === token,
    )
  ) {
    return false;
  }
  return releaseAccountThrottler(token);
}

export async function releaseRotatedTelegramAccountThrottler(
  prevCfg: OpenClawConfig,
  nextCfg: OpenClawConfig,
  accountId: string,
): Promise<boolean> {
  const previousToken = readSourceToken(prevCfg, accountId);
  const nextToken = readSourceToken(nextCfg, accountId);
  if (previousToken === nextToken) {
    return false;
  }
  await releaseSourceAccountThrottler(previousToken, nextCfg);
  return true;
}

export async function releaseRemovedTelegramAccountThrottler(
  prevCfg: OpenClawConfig,
  accountId: string,
): Promise<boolean> {
  const token = readSourceToken(prevCfg, accountId);
  return releaseSourceAccountThrottler(token, prevCfg, accountId);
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

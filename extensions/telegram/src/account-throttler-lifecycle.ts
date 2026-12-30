import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { releaseAccountThrottler } from "./account-throttler.js";
import { listTelegramAccountIds, resolveTelegramAccount } from "./accounts.js";
import { releaseStoppedTelegramPollingLease } from "./polling-lease.js";
import { getOptionalTelegramRuntime } from "./runtime.js";

function telegramTokenStillInUse(
  cfg: OpenClawConfig,
  token: string,
  excludeAccountId?: string,
): boolean {
  const excluded =
    excludeAccountId === undefined ? undefined : normalizeOptionalAccountId(excludeAccountId);
  return listTelegramAccountIds(cfg).some(
    (accountId) =>
      accountId !== excluded && resolveTelegramAccount({ cfg, accountId }).token.trim() === token,
  );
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
  if (telegramTokenStillInUse(resolvedCfg, token, excludeAccountId)) {
    return false;
  }
  return releaseAccountThrottler(token);
}

export async function releaseRotatedTelegramAccountThrottler(
  prevCfg: OpenClawConfig,
  nextCfg: OpenClawConfig,
  accountId: string,
): Promise<boolean> {
  const previousToken = resolveTelegramAccount({ cfg: prevCfg, accountId }).token.trim();
  const nextToken = resolveTelegramAccount({ cfg: nextCfg, accountId }).token.trim();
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
  const token = resolveTelegramAccount({ cfg: prevCfg, accountId }).token.trim();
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

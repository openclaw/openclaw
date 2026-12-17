import {
  createAccountActionGate,
  normalizeAccountId,
  normalizeOptionalAccountId,
  resolveAccountWithDefaultFallback,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/account-core";
import type {
  TelegramAccountConfig,
  TelegramActionConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { formatSetExplicitDefaultInstruction } from "openclaw/plugin-sdk/routing";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  listTelegramAccountIds,
  mergeTelegramAccountConfig,
  resolveTelegramAccountConfig,
} from "./account-config.js";
import { resolveDefaultTelegramAccountSelection } from "./account-selection.js";
import type { TelegramTransport } from "./fetch.js";
import { resolveTelegramToken } from "./token.js";

type CredentialUnavailableDiagnostic = NonNullable<
  ReturnType<typeof resolveTelegramToken>["credentialDiagnostics"]
>[number];

export { mergeTelegramAccountConfig, resolveTelegramAccountConfig } from "./account-config.js";
export { listTelegramAccountIds } from "./account-config.js";

const log = createSubsystemLogger("telegram/accounts");

export type ResolvedTelegramAccount = {
  accountId: string;
  enabled: boolean;
  name?: string;
  token: string;
  tokenSource: "env" | "tokenFile" | "config" | "none";
  tokenStatus: "available" | "configured_unavailable" | "missing";
  credentialDiagnostics?: CredentialUnavailableDiagnostic[];
  config: TelegramAccountConfig;
};

export type TelegramMediaRuntimeOptions = {
  token: string;
  transport?: TelegramTransport;
  apiRoot?: string;
  trustedLocalFileRoots?: readonly string[];
  dangerouslyAllowPrivateNetwork?: boolean;
};

let emittedMissingDefaultWarn = false;

export function resolveDefaultTelegramAccountId(cfg: OpenClawConfig): string {
  const selection = resolveDefaultTelegramAccountSelection(cfg);
  if (selection.shouldWarnMissingDefault && !emittedMissingDefaultWarn) {
    emittedMissingDefaultWarn = true;
    log.warn(
      `channels.telegram: accounts.default is missing; falling back to "${selection.accountId}". ` +
        `${formatSetExplicitDefaultInstruction("telegram")} to avoid routing surprises in multi-account setups.`,
    );
  }
  return selection.accountId;
}

export function createTelegramActionGate(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): (key: keyof TelegramActionConfig, defaultValue?: boolean) => boolean {
  const accountId = params.accountId ?? resolveDefaultTelegramAccountId(params.cfg);
  return createAccountActionGate({
    baseActions: params.cfg.channels?.telegram?.actions,
    accountActions: resolveTelegramAccountConfig(params.cfg, accountId)?.actions,
  });
}

export function telegramTopicCreationBlock(params: { cfg: OpenClawConfig; accountId: string }) {
  return createTelegramActionGate(params)("createForumTopic")
    ? undefined
    : "Topic creation is off for this bot. Ask the bot administrator to enable actions.createForumTopic for this Telegram account.";
}

export function resolveTelegramMediaRuntimeOptions(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  token: string;
  transport?: TelegramTransport;
}): TelegramMediaRuntimeOptions {
  const normalizedAccountId = normalizeOptionalAccountId(params.accountId);
  const accountCfg = normalizedAccountId
    ? mergeTelegramAccountConfig(params.cfg, normalizedAccountId)
    : params.cfg.channels?.telegram;
  return {
    token: params.token,
    transport: params.transport,
    apiRoot: accountCfg?.apiRoot,
    trustedLocalFileRoots: accountCfg?.trustedLocalFileRoots,
    dangerouslyAllowPrivateNetwork: accountCfg?.network?.dangerouslyAllowPrivateNetwork,
  };
}

export type TelegramPollActionGateState = {
  sendMessageEnabled: boolean;
  pollEnabled: boolean;
  enabled: boolean;
};

export function resolveTelegramPollActionGateState(
  isActionEnabled: (key: keyof TelegramActionConfig, defaultValue?: boolean) => boolean,
): TelegramPollActionGateState {
  const sendMessageEnabled = isActionEnabled("sendMessage");
  const pollEnabled = isActionEnabled("poll");
  return {
    sendMessageEnabled,
    pollEnabled,
    enabled: sendMessageEnabled && pollEnabled,
  };
}

export function resolveTelegramAccountFallback<T extends { tokenSource: string }>(
  params: { cfg: OpenClawConfig; accountId?: string | null },
  resolvePrimary: (accountId: string) => T,
): T {
  return resolveAccountWithDefaultFallback({
    accountId: params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
    normalizeAccountId,
    resolvePrimary,
    hasCredential: (account) => account.tokenSource !== "none",
    resolveDefaultAccountId: () => resolveDefaultTelegramAccountId(params.cfg),
  });
}

export function resolveTelegramAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): ResolvedTelegramAccount {
  const baseEnabled = params.cfg.channels?.telegram?.enabled !== false;

  const resolve = (accountId: string) => {
    const merged = mergeTelegramAccountConfig(params.cfg, accountId);
    const accountEnabled = merged.enabled !== false;
    const enabled = baseEnabled && accountEnabled;
    const tokenResolution = resolveTelegramToken(params.cfg, { accountId });
    return {
      accountId,
      enabled,
      name: normalizeOptionalString(merged.name),
      token: tokenResolution.token,
      tokenSource: tokenResolution.source,
      tokenStatus: tokenResolution.credentialDiagnostics?.length
        ? "configured_unavailable"
        : tokenResolution.token
          ? "available"
          : "missing",
      ...(tokenResolution.credentialDiagnostics
        ? { credentialDiagnostics: tokenResolution.credentialDiagnostics }
        : {}),
      config: merged,
    } satisfies ResolvedTelegramAccount;
  };

  return resolveTelegramAccountFallback(params, resolve);
}

export function listEnabledTelegramAccounts(cfg: OpenClawConfig): ResolvedTelegramAccount[] {
  const baseEnabled = cfg.channels?.telegram?.enabled !== false;
  if (!baseEnabled) {
    return [];
  }
  return listTelegramAccountIds(cfg)
    .filter((accountId) => mergeTelegramAccountConfig(cfg, accountId).enabled !== false)
    .map((accountId) => resolveTelegramAccount({ cfg, accountId }));
}

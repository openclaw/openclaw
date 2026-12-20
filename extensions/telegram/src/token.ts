import { resolveNormalizedAccountEntry } from "openclaw/plugin-sdk/account-core";
import type { BaseTokenResolution } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
  normalizeOptionalAccountId,
} from "openclaw/plugin-sdk/routing";
import { tryReadSecretFileSync } from "openclaw/plugin-sdk/secret-file-runtime";
import {
  normalizeSecretInputString,
  resolveSecretInputString,
} from "openclaw/plugin-sdk/secret-input";
import { canResolveEnvSecretRefInReadOnlyPath } from "openclaw/plugin-sdk/secret-ref-readonly";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountId } from "./account-selection.js";
import { telegramApiEndpointId } from "./api-root.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";

type CredentialUnavailableDiagnostic = Extract<
  ReturnType<typeof tryReadSecretFileSync>,
  { status: "configured_unavailable" }
>["diagnostic"];

type TelegramTokenSource = "env" | "tokenFile" | "config" | "none";

export type TelegramTokenResolution = BaseTokenResolution & {
  source: TelegramTokenSource;
  credentialDiagnostics?: CredentialUnavailableDiagnostic[];
};

export function readTelegramTokenFile(
  tokenFile: string,
  configPath: string,
  logMissingFile?: (message: string) => void,
): TelegramTokenResolution & { source: "tokenFile" } {
  const result = tryReadSecretFileSync(
    tokenFile,
    "Telegram bot token",
    { rejectSymlink: true },
    { configPath },
  );
  if (result.status === "available") {
    return { token: result.value, source: "tokenFile" };
  }
  logMissingFile?.(`${configPath} is configured but unavailable`);
  return {
    token: "",
    source: "tokenFile",
    credentialDiagnostics: [result.diagnostic],
  };
}

type TelegramTokenMode = "inspect" | "strict";

type TelegramTokenValueResolution =
  | { status: "available"; value: string }
  | { status: "configured_unavailable" }
  | { status: "missing" };

function resolveEnvSecretRefValue(params: {
  mode: TelegramTokenMode;
  cfg?: Pick<OpenClawConfig, "secrets">;
  provider: string;
  id: string;
}): string | undefined {
  if (canResolveEnvSecretRefInReadOnlyPath(params)) {
    return normalizeSecretInputString(process.env[params.id]);
  }
  if (params.mode === "inspect") {
    return undefined;
  }
  const providerConfig = params.cfg?.secrets?.providers?.[params.provider];
  if (!providerConfig) {
    throw new Error(
      `Secret provider "${params.provider}" is not configured (ref: env:${params.provider}:${params.id}).`,
    );
  }
  if (providerConfig.source !== "env") {
    throw new Error(
      `Secret provider "${params.provider}" has source "${providerConfig.source}" but ref requests "env".`,
    );
  }
  throw new Error(
    `Environment variable "${params.id}" is not allowlisted in secrets.providers.${params.provider}.allowlist.`,
  );
}

function resolveTelegramTokenValue(params: {
  mode: TelegramTokenMode;
  cfg?: Pick<OpenClawConfig, "secrets">;
  value: unknown;
  path: string;
}): TelegramTokenValueResolution {
  const resolved = resolveSecretInputString({
    value: params.value,
    path: params.path,
    defaults: params.cfg?.secrets?.defaults,
    mode: "inspect",
  });
  if (resolved.status === "available" || resolved.status === "missing") {
    return resolved;
  }
  if (resolved.ref.source === "env") {
    const envValue = resolveEnvSecretRefValue({
      mode: params.mode,
      cfg: params.cfg,
      provider: resolved.ref.provider,
      id: resolved.ref.id,
    });
    return envValue
      ? { status: "available", value: envValue }
      : { status: "configured_unavailable" };
  }
  // Saved-route inspection cannot resolve file or exec references. Keep the
  // credential unavailable so lookup never inherits a different bot.
  if (params.mode === "inspect") {
    return { status: "configured_unavailable" };
  }
  resolveSecretInputString({
    value: params.value,
    path: params.path,
    defaults: params.cfg?.secrets?.defaults,
    mode: "strict",
  });
  return { status: "configured_unavailable" };
}

type ResolveTelegramTokenOpts = {
  envToken?: string | null;
  accountId?: string | null;
  logMissingFile?: (message: string) => void;
};

type TelegramTokenFile = {
  tokenFile: string;
  path: string;
};

export async function prepareTelegramDeliveryBotId(cfg: OpenClawConfig, accountId: string) {
  const source = selectTelegramToken(cfg, { accountId }, "inspect");
  if (!("tokenFile" in source)) {
    return resolveTelegramBotUserIdFromToken(source.token);
  }
  const { readSecretFile } = await import("openclaw/plugin-sdk/secret-file");
  const token = await readSecretFile(source.tokenFile, "Telegram bot token", {
    rejectSymlink: true,
  }).catch(() => undefined);
  return resolveTelegramBotUserIdFromToken(token);
}

export function resolveTelegramAccountBotId(
  cfg: OpenClawConfig,
  accountId: string,
  mode: TelegramTokenMode,
  fileBotIds?: Map<string, number | undefined>,
) {
  const source = selectTelegramToken(cfg, { accountId }, mode);
  if (!("tokenFile" in source)) {
    return resolveTelegramBotUserIdFromToken(source.token);
  }
  // A token file can change bots without a config reload. Share both hits and
  // misses only within the current inspection or binding operation.
  const { tokenFile, path } = source;
  if (fileBotIds?.has(tokenFile)) {
    return fileBotIds.get(tokenFile);
  }
  const botId = resolveTelegramBotUserIdFromToken(readTelegramTokenFile(tokenFile, path).token);
  fileBotIds?.set(tokenFile, botId);
  return botId;
}

// A selection may inspect many private topics. Reuse one credential observation,
// including an unavailable file, but start fresh after any asynchronous boundary.
export function prepareTelegramBindingBot(
  cfg: OpenClawConfig,
  accountId: string,
  initialOwner?: { botUserId?: number },
) {
  let owner = initialOwner;
  return () => {
    owner ??= { botUserId: resolveTelegramAccountBotId(cfg, accountId, "inspect") };
    return owner.botUserId;
  };
}

export function isTelegramTopicBotCurrent(
  cfg: OpenClawConfig,
  accountId: string,
  botUserId: number | undefined,
  explicitBotUserId?: number,
  botApiEndpointId?: string,
) {
  const account = mergeTelegramAccountConfig(cfg, accountId);
  if (
    cfg.channels?.telegram?.enabled === false ||
    account.enabled === false ||
    (botApiEndpointId !== undefined && botApiEndpointId !== telegramApiEndpointId(account.apiRoot))
  ) {
    return false;
  }
  return (
    botUserId === undefined ||
    botUserId === (resolveTelegramAccountBotId(cfg, accountId, "inspect") ?? explicitBotUserId)
  );
}

export function resolveTelegramToken(
  cfg?: OpenClawConfig,
  opts: ResolveTelegramTokenOpts = {},
): TelegramTokenResolution {
  const source = selectTelegramToken(cfg, opts, "strict");
  return "tokenFile" in source
    ? readTelegramTokenFile(source.tokenFile, source.path, opts.logMissingFile)
    : source;
}

function selectTelegramToken(
  cfg: OpenClawConfig | undefined,
  opts: ResolveTelegramTokenOpts,
  mode: TelegramTokenMode,
): TelegramTokenResolution | TelegramTokenFile {
  const requestedAccountId = normalizeOptionalAccountId(opts.accountId);
  const accountId =
    requestedAccountId ?? (cfg ? resolveDefaultTelegramAccountId(cfg) : DEFAULT_ACCOUNT_ID);
  const telegramCfg = cfg?.channels?.telegram;

  const accountCfg = Array.isArray(telegramCfg?.accounts)
    ? undefined
    : resolveNormalizedAccountEntry(telegramCfg?.accounts, accountId, normalizeAccountId);

  if (
    accountId !== DEFAULT_ACCOUNT_ID &&
    !accountCfg &&
    Object.keys(asNonArrayRecord(telegramCfg?.accounts)).length > 0
  ) {
    opts.logMissingFile?.(
      `channels.telegram.accounts: unknown accountId "${accountId}" — not found in config, refusing channel-level fallback`,
    );
    return { token: "", source: "none" };
  }

  for (const { config, path } of [
    { config: accountCfg, path: `channels.telegram.accounts.${accountId}` },
    { config: telegramCfg, path: "channels.telegram" },
  ]) {
    const tokenFile = config?.tokenFile?.trim();
    if (tokenFile && cfg) {
      return { tokenFile, path: `${path}.tokenFile` };
    }
    const token = resolveTelegramTokenValue({
      mode,
      cfg,
      value: config?.botToken,
      path: `${path}.botToken`,
    });
    if (token.status === "available") {
      return { token: token.value, source: "config" };
    }
    if (token.status === "configured_unavailable") {
      return { token: "", source: "none" };
    }
  }

  const allowEnv = accountId === DEFAULT_ACCOUNT_ID;
  const envToken = allowEnv ? (opts.envToken ?? process.env.TELEGRAM_BOT_TOKEN)?.trim() : "";
  if (envToken) {
    return { token: envToken, source: "env" };
  }

  return { token: "", source: "none" };
}

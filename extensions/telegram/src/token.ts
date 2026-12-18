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
import { resolveDefaultTelegramAccountId } from "./account-selection.js";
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
  cfg: OpenClawConfig;
  accountId: string;
  tokenFile: string;
  path: string;
};

const fileBotIds = new WeakMap<OpenClawConfig, Map<string, { path: string; botId: number }>>();

function resolveFileToken(file: TelegramTokenFile, logMissingFile?: (message: string) => void) {
  const { cfg, accountId, tokenFile, path } = file;
  const result = readTelegramTokenFile(tokenFile, path, logMissingFile);
  const botId = resolveTelegramBotUserIdFromToken(result.token);
  let ids = fileBotIds.get(cfg);
  if (botId === undefined) {
    ids?.delete(accountId);
    return { result, botId };
  }
  if (!ids) {
    ids = new Map();
    fileBotIds.set(cfg, ids);
  }
  ids.set(accountId, { path: tokenFile, botId });
  return { result, botId };
}

export function resolveTelegramAccountBotId(
  cfg: OpenClawConfig,
  accountId: string,
  mode: TelegramTokenMode,
  unavailableFiles?: Set<string>,
) {
  const source = selectTelegramToken(cfg, { accountId }, mode);
  if (!("tokenFile" in source)) {
    return resolveTelegramBotUserIdFromToken(source.token);
  }
  const known = fileBotIds.get(cfg)?.get(source.accountId);
  if (known?.path === source.tokenFile) {
    return known.botId;
  }
  if (unavailableFiles?.has(source.tokenFile)) {
    return undefined;
  }
  const { botId } = resolveFileToken(source);
  if (botId === undefined) {
    unavailableFiles?.add(source.tokenFile);
  }
  return botId;
}

export function resolveTelegramToken(
  cfg?: OpenClawConfig,
  opts: ResolveTelegramTokenOpts = {},
): TelegramTokenResolution {
  const source = selectTelegramToken(cfg, opts, "strict");
  return "tokenFile" in source ? resolveFileToken(source, opts.logMissingFile).result : source;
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
      return { cfg, accountId, tokenFile, path: `${path}.tokenFile` };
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

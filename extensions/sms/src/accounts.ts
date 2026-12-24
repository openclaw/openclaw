import {
  createAccountListHelpers,
  resolveChannelMediaMaxBytes,
} from "openclaw/plugin-sdk/account-helpers";
import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import { DEFAULT_ACCOUNT_ID, type OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import {
  resolveSecretInputString,
  type SecretInputStringResolution,
  type SecretInputStringResolutionMode,
} from "openclaw/plugin-sdk/secret-input";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  getSignalWireWebhookPathIssue,
  getSmsChannelConfig,
  getSmsProviderConfigIssues,
  hasConfiguredTwilioSmsAccount,
  hasSmsBaseAccount,
  readSmsAccountConfig,
} from "./account-config.js";
import { normalizeSmsAllowFrom, normalizeSmsPhoneNumber } from "./phone.js";
import { parseSmsPublicWebhookUrl } from "./public-webhook-url.js";
import type { ResolvedSmsAccount, SmsChannelConfig } from "./types.js";

const CHANNEL_ID = "sms";
const DEFAULT_TEXT_CHUNK_LIMIT = 1500;

function parseList(raw: unknown): string[] {
  if (!raw) {
    return [];
  }
  const entries = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? normalizeStringEntries(raw.split(","))
      : [raw];
  return entries.map((entry) => normalizeSmsAllowFrom(String(entry))).filter(Boolean);
}

function parseTextChunkLimit(raw: unknown): number {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return parseStrictPositiveInteger(raw.trim()) ?? DEFAULT_TEXT_CHUNK_LIMIT;
  }
  return DEFAULT_TEXT_CHUNK_LIMIT;
}

const { listAccountIds: listSmsAccountIds, resolveDefaultAccountId: resolveDefaultSmsAccountId } =
  createAccountListHelpers<Record<string, unknown> & SmsChannelConfig>(CHANNEL_ID, {
    fallbackAccountIdWhenEmpty: false,
    hasImplicitDefaultAccount: (cfg) => hasSmsBaseAccount(getSmsChannelConfig(cfg), process.env),
    omitKeys: ["defaultAccount"],
  });

export { listSmsAccountIds, resolveDefaultSmsAccountId };

export function resolveSmsAccount(
  cfg: OpenClawConfig,
  accountId?: string | null,
): ResolvedSmsAccount {
  return readSmsAccount(cfg, accountId, "strict").account;
}

function readSmsAccount(
  cfg: OpenClawConfig,
  accountId: string | null | undefined,
  mode: SecretInputStringResolutionMode,
): {
  account: ResolvedSmsAccount;
  configured: boolean;
  tokenStatus: SecretInputStringResolution["status"];
  signingKeyStatus?: SecretInputStringResolution["status"];
} {
  const channel = getSmsChannelConfig(cfg);
  const id = normalizeOptionalAccountId(accountId) ?? resolveDefaultSmsAccountId(cfg);
  const { account: merged, provider, webhookPath } = readSmsAccountConfig(channel, id, process.env);
  const path = id === DEFAULT_ACCOUNT_ID ? "channels.sms" : `channels.sms.accounts.${id}`;
  if (!provider) {
    throw new Error(`${path}.provider must be "twilio" or "signalwire".`);
  }
  const enabled = merged.enabled !== false;
  const issues = getSmsProviderConfigIssues(merged, provider, provider === "signalwire");
  if (provider === "signalwire" && enabled) {
    const conflict = getSignalWireWebhookPathIssue(channel, id, webhookPath, process.env);
    if (conflict) {
      issues.push(conflict);
    }
  }
  if (mode === "strict" && enabled && issues.length) {
    throw new Error(issues.map(({ field, message }) => `${path}.${field}: ${message}`).join(" "));
  }
  const secretMode = provider === "signalwire" && !enabled ? "inspect" : mode;
  const authToken = resolveSecretInputString({
    value: merged.authToken,
    path: `${path}.authToken`,
    mode: secretMode,
  });
  const signingKey =
    provider === "signalwire"
      ? resolveSecretInputString({
          value: merged.webhookSigningKey,
          path: `${path}.webhookSigningKey`,
          mode: secretMode,
        })
      : undefined;
  const env = id === DEFAULT_ACCOUNT_ID ? process.env : {};
  const account: ResolvedSmsAccount = {
    accountId: id,
    enabled,
    provider,
    accountSid: (merged.accountSid ?? "").trim(),
    authToken: authToken.value ?? "",
    ...(provider === "signalwire"
      ? {
          signalwireSpaceUrl: merged.signalwireSpaceUrl?.toLowerCase(),
          webhookSigningKey: signingKey?.value,
        }
      : {}),
    fromNumber:
      provider === "signalwire"
        ? (merged.fromNumber ?? "")
        : normalizeSmsPhoneNumber(merged.fromNumber ?? ""),
    messagingServiceSid: (merged.messagingServiceSid ?? "").trim(),
    defaultTo: normalizeSmsPhoneNumber(merged.defaultTo ?? ""),
    webhookPath,
    publicWebhookUrl: merged.publicWebhookUrl ?? "",
    dangerouslyDisableSignatureValidation: merged.dangerouslyDisableSignatureValidation === true,
    dmPolicy: merged.dmPolicy ?? "pairing",
    allowFrom: parseList(merged.allowFrom ?? env.SMS_ALLOWED_USERS),
    textChunkLimit: parseTextChunkLimit(merged.textChunkLimit ?? env.SMS_TEXT_CHUNK_LIMIT),
    mediaMaxBytes: resolveChannelMediaMaxBytes({
      cfg,
      accountId: id,
      resolveChannelLimitMb: () => merged.mediaMaxMb,
    }),
  };
  return {
    account,
    configured:
      issues.length === 0 && (provider === "signalwire" || hasConfiguredTwilioSmsAccount(merged)),
    tokenStatus: authToken.status,
    signingKeyStatus: signingKey?.status,
  };
}

export function inspectSmsAccount(cfg: OpenClawConfig, accountId?: string | null) {
  const { account, configured, tokenStatus, signingKeyStatus } = readSmsAccount(
    cfg,
    accountId,
    "inspect",
  );
  return {
    accountId: account.accountId,
    provider: account.provider,
    name: account.fromNumber || account.messagingServiceSid || "SMS",
    enabled: account.enabled,
    configured,
    tokenStatus,
    ...(signingKeyStatus ? { signingKeyStatus } : {}),
    webhookPath: account.webhookPath,
    signatureValidation:
      account.provider === "signalwire"
        ? configured
          ? "configured"
          : "unconfigured"
        : account.dangerouslyDisableSignatureValidation
          ? "configured"
          : !account.publicWebhookUrl
            ? "missing-public-url"
            : parseSmsPublicWebhookUrl(account.publicWebhookUrl)
              ? "configured"
              : "invalid-public-url",
  };
}

export function isSmsAccountConfigured(account: ResolvedSmsAccount): boolean {
  if (account.provider === "signalwire") {
    return (
      getSmsProviderConfigIssues(
        {
          ...account,
          messagingServiceSid: account.messagingServiceSid || undefined,
        },
        account.provider,
        true,
      ).length === 0
    );
  }
  return hasConfiguredTwilioSmsAccount(account);
}

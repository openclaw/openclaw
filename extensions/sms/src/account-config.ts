import {
  DEFAULT_ACCOUNT_ID,
  hasConfiguredAccountValue,
  normalizeOptionalAccountId,
  resolveAccountEntry,
} from "openclaw/plugin-sdk/account-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { hasConfiguredSecretInput } from "openclaw/plugin-sdk/secret-input";
import { canonicalizeWebhookRouteKey } from "openclaw/plugin-sdk/webhook-targets";
import { isSmsE164Number, normalizeSmsPhoneNumber } from "./phone.js";
import {
  resolveSignalWireStatusCallbackUrl,
  SIGNALWIRE_STATUS_CALLBACK_PARAM,
} from "./public-webhook-url.js";
import type { SmsAccountConfig, SmsChannelConfig } from "./types.js";

export const SMS_PROVIDERS = ["twilio", "signalwire"] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

const TWILIO_ENV = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_PHONE_NUMBER",
  "TWILIO_SMS_FROM",
  "TWILIO_MESSAGING_SERVICE_SID",
] as const;
const SIGNALWIRE_ENV = [
  "SIGNALWIRE_PROJECT_ID",
  "SIGNALWIRE_API_TOKEN",
  "SIGNALWIRE_PHONE_NUMBER",
  "SIGNALWIRE_SPACE_URL",
  "SIGNALWIRE_SIGNING_KEY",
] as const;
const PROVIDER_FIELDS = [
  "accountSid",
  "authToken",
  "fromNumber",
  "messagingServiceSid",
  "signalwireSpaceUrl",
  "webhookSigningKey",
] as const;

export function resolveSmsProvider(value: unknown): SmsProvider | undefined {
  return value === undefined ? "twilio" : SMS_PROVIDERS.find((provider) => provider === value);
}

export function normalizeSignalWireSpaceHostname(host: string | undefined): string | undefined {
  return host && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.signalwire\.com$/i.test(host)
    ? host.toLowerCase()
    : undefined;
}

export function isSignalWireProjectId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
}

export function getSmsChannelConfig(cfg: OpenClawConfig): SmsChannelConfig | undefined {
  return cfg.channels?.sms as SmsChannelConfig | undefined;
}

export function hasSmsBaseAccount(
  channel: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  const provider = resolveSmsProvider(channel?.provider);
  if (!provider) {
    return false;
  }
  const rootFields =
    provider === "twilio"
      ? ["accountSid", "fromNumber", "messagingServiceSid"]
      : ["accountSid", "fromNumber", "signalwireSpaceUrl", "webhookSigningKey"];
  return (
    rootFields.some((field) => hasConfiguredAccountValue(channel?.[field])) ||
    hasConfiguredSecretInput(channel?.authToken) ||
    (provider === "twilio" ? TWILIO_ENV : SIGNALWIRE_ENV).some((key) =>
      hasConfiguredAccountValue(env[key]),
    )
  );
}

export function mergeSmsAccountConfig(
  channel: SmsChannelConfig | undefined,
  account?: SmsAccountConfig,
): SmsAccountConfig {
  const { accounts: _accounts, defaultAccount: _defaultAccount, ...defaults } = channel ?? {};
  if (
    account?.provider !== undefined &&
    account.provider !== resolveSmsProvider(defaults.provider)
  ) {
    for (const field of PROVIDER_FIELDS) {
      delete defaults[field];
    }
  }
  return {
    ...defaults,
    ...account,
    enabled: channel?.enabled !== false && account?.enabled !== false,
  };
}

export function readSmsAccountConfig(
  channel: SmsChannelConfig | undefined,
  accountId: string,
  env: NodeJS.ProcessEnv,
) {
  const account = mergeSmsAccountConfig(channel, resolveAccountEntry(channel?.accounts, accountId));
  const provider = resolveSmsProvider(account.provider);
  const fallback = accountId === DEFAULT_ACCOUNT_ID ? env : {};
  if (provider === "twilio") {
    account.accountSid ??= fallback.TWILIO_ACCOUNT_SID;
    account.authToken ??= fallback.TWILIO_AUTH_TOKEN;
    account.fromNumber ??= fallback.TWILIO_PHONE_NUMBER?.trim()
      ? fallback.TWILIO_PHONE_NUMBER
      : fallback.TWILIO_SMS_FROM;
    account.messagingServiceSid ??= fallback.TWILIO_MESSAGING_SERVICE_SID;
  } else if (provider === "signalwire") {
    account.accountSid ??= fallback.SIGNALWIRE_PROJECT_ID;
    account.authToken ??= fallback.SIGNALWIRE_API_TOKEN;
    account.fromNumber ??= fallback.SIGNALWIRE_PHONE_NUMBER;
    account.signalwireSpaceUrl ??= fallback.SIGNALWIRE_SPACE_URL;
    account.webhookSigningKey ??= fallback.SIGNALWIRE_SIGNING_KEY;
  }
  account.webhookPath =
    (account.webhookPath ?? fallback.SMS_WEBHOOK_PATH)?.trim() || "/webhooks/sms";
  account.publicWebhookUrl = (account.publicWebhookUrl ?? fallback.SMS_PUBLIC_WEBHOOK_URL)?.trim();
  account.dangerouslyDisableSignatureValidation =
    account.dangerouslyDisableSignatureValidation === true ||
    fallback.SMS_DANGEROUSLY_DISABLE_SIGNATURE_VALIDATION === "true";
  return { account, provider, webhookPath: account.webhookPath };
}

type SmsConfigIssue = { field: keyof SmsAccountConfig; message: string };

export function getSmsProviderConfigIssues(
  account: SmsAccountConfig,
  provider: SmsProvider,
  requireCredentials = false,
): SmsConfigIssue[] {
  const issues: SmsConfigIssue[] = [];
  function check(field: keyof SmsAccountConfig, valid: boolean, message: string) {
    if (!valid && (requireCredentials || account[field] !== undefined)) {
      issues.push({ field, message });
    }
  }

  if (provider === "twilio") {
    for (const field of ["signalwireSpaceUrl", "webhookSigningKey"] as const) {
      if (account[field] !== undefined) {
        issues.push({ field, message: `${field} requires provider "signalwire".` });
      }
    }
    return issues;
  }

  check(
    "accountSid",
    isSignalWireProjectId(account.accountSid),
    "Set accountSid to the SignalWire Project ID (UUID).",
  );
  check(
    "authToken",
    hasConfiguredSecretInput(account.authToken),
    "Set authToken to a SignalWire API token or SecretRef.",
  );
  check(
    "signalwireSpaceUrl",
    Boolean(normalizeSignalWireSpaceHostname(account.signalwireSpaceUrl)),
    "Set signalwireSpaceUrl to a Space hostname such as my-space.signalwire.com.",
  );
  check(
    "webhookSigningKey",
    hasConfiguredSecretInput(account.webhookSigningKey),
    "Set webhookSigningKey to the SignalWire Signing Key or SecretRef.",
  );
  check(
    "fromNumber",
    isSmsE164Number(account.fromNumber),
    "Set fromNumber to an E.164 phone number.",
  );
  check(
    "publicWebhookUrl",
    Boolean(resolveSignalWireStatusCallbackUrl(account.publicWebhookUrl ?? "")),
    `Set publicWebhookUrl to an HTTPS URL without credentials, a fragment, or the ${SIGNALWIRE_STATUS_CALLBACK_PARAM} query parameter.`,
  );
  if (account.messagingServiceSid !== undefined) {
    issues.push({
      field: "messagingServiceSid",
      message: "SignalWire requires fromNumber instead of messagingServiceSid.",
    });
  }
  if (account.dangerouslyDisableSignatureValidation) {
    issues.push({
      field: "dangerouslyDisableSignatureValidation",
      message: "SignalWire requires webhook signature validation.",
    });
  }
  return issues;
}

export function getSignalWireWebhookPathIssue(
  channel: SmsChannelConfig | undefined,
  accountId: string,
  path: string,
  env: NodeJS.ProcessEnv,
): SmsConfigIssue | undefined {
  const ids = new Set(
    Object.keys(channel?.accounts ?? {}).map((id) => normalizeOptionalAccountId(id) ?? id),
  );
  if (hasSmsBaseAccount(channel, env)) {
    ids.add(DEFAULT_ACCOUNT_ID);
  }
  const key = canonicalizeWebhookRouteKey(path);
  ids.delete(normalizeOptionalAccountId(accountId) ?? accountId);
  for (const id of ids) {
    const other = readSmsAccountConfig(channel, id, env);
    if (other.account.enabled && canonicalizeWebhookRouteKey(other.webhookPath) === key) {
      return {
        field: "webhookPath",
        message: "Use a distinct webhookPath for each enabled SMS account.",
      };
    }
  }
  return undefined;
}

export function hasConfiguredTwilioSmsAccount(account: SmsAccountConfig): boolean {
  return Boolean(
    account.accountSid?.trim() &&
    hasConfiguredSecretInput(account.authToken) &&
    (normalizeSmsPhoneNumber(account.fromNumber ?? "") || account.messagingServiceSid?.trim()),
  );
}

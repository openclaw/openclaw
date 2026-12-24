import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  getSignalWireWebhookPathIssue,
  getSmsChannelConfig,
  getSmsProviderConfigIssues,
  hasConfiguredTwilioSmsAccount,
  readSmsAccountConfig,
} from "./src/account-config.js";

export function hasConfiguredSmsChannelState(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const channel = getSmsChannelConfig(params.cfg);
  const env = params.env ?? process.env;
  const ids = new Set([
    DEFAULT_ACCOUNT_ID,
    ...Object.keys(channel?.accounts ?? {}).map((id) => normalizeOptionalAccountId(id) ?? id),
  ]);
  return [...ids].some((id) => {
    const { account, provider, webhookPath } = readSmsAccountConfig(channel, id, env);
    if (
      !account.enabled ||
      !provider ||
      getSmsProviderConfigIssues(account, provider, true).length
    ) {
      return false;
    }
    return provider === "twilio"
      ? hasConfiguredTwilioSmsAccount(account)
      : !getSignalWireWebhookPathIssue(channel, id, webhookPath, env);
  });
}

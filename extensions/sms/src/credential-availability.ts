import { assertSecretOwnerAvailable } from "openclaw/plugin-sdk/channel-secret-owner-runtime";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveSmsAccount } from "./accounts.js";
import type { ResolvedSmsAccount } from "./types.js";

export function assertSmsCredentialOwnerAvailable(account: ResolvedSmsAccount): void {
  assertSecretOwnerAvailable("account", `sms:${account.accountId}`);
  const runtimeConfig = getRuntimeConfigSnapshot();
  if (!runtimeConfig) {
    return;
  }
  const current = resolveSmsAccount(runtimeConfig, account.accountId);
  if (
    current.provider !== account.provider ||
    current.accountSid !== account.accountSid ||
    current.authToken !== account.authToken ||
    (account.provider === "signalwire" &&
      (!current.enabled ||
        current.signalwireSpaceUrl !== account.signalwireSpaceUrl ||
        current.webhookSigningKey !== account.webhookSigningKey ||
        current.fromNumber !== account.fromNumber ||
        current.webhookPath !== account.webhookPath ||
        current.publicWebhookUrl !== account.publicWebhookUrl))
  ) {
    throw new Error(`SMS credentials changed for ${account.accountId}; retry the operation.`);
  }
}

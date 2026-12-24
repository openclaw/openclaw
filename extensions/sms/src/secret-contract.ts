import {
  collectConditionalChannelFieldAssignments,
  createChannelSecretContract,
  hasOwnProperty,
} from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import { hasSmsBaseAccount, resolveSmsProvider } from "./account-config.js";

const SECRET_FIELDS = ["authToken", "webhookSigningKey"] as const;

export const channelSecrets = createChannelSecretContract({
  channelKey: "sms",
  account: SECRET_FIELDS,
  channel: SECRET_FIELDS,
  hasImplicitDefaultAccount: ({ channel, context }) => {
    if (resolveSmsProvider(channel.provider) === "twilio") {
      return (
        (typeof channel.defaultTo === "string" && Boolean(channel.defaultTo.trim())) ||
        hasSmsBaseAccount({ ...channel, authToken: undefined }, context.env)
      );
    }
    return hasSmsBaseAccount(channel, context.env);
  },
  collect(params) {
    const rootProvider = resolveSmsProvider(params.channel.provider);
    const providerOf = (account: Record<string, unknown>) =>
      account.provider === undefined ? rootProvider : resolveSmsProvider(account.provider);
    for (const field of SECRET_FIELDS) {
      const activeFor = (provider: ReturnType<typeof resolveSmsProvider>) =>
        provider !== undefined && (field === "authToken" || provider === "signalwire");
      collectConditionalChannelFieldAssignments({
        ...params,
        field,
        topLevelActiveWithoutAccounts: activeFor(rootProvider),
        topLevelInheritedAccountActive: ({ account, enabled }) =>
          enabled &&
          activeFor(rootProvider) &&
          providerOf(account) === rootProvider &&
          !hasOwnProperty(account, field),
        accountActive: ({ account, enabled }) => enabled && activeFor(providerOf(account)),
        topInactiveReason: `no enabled SMS account uses this top-level ${field}.`,
        accountInactiveReason: ({ account, enabled }) =>
          enabled && !activeFor(providerOf(account))
            ? `The SMS provider does not use ${field}.`
            : "SMS account is disabled.",
      });
    }
  },
});

export const { secretTargetRegistryEntries, collectRuntimeConfigAssignments } = channelSecrets;

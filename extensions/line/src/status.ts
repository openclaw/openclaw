import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import {
  buildTokenChannelStatusSummary,
  collectIssuesForEnabledAccounts,
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
  createDependentCredentialStatusIssueCollector,
} from "openclaw/plugin-sdk/status-helpers";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { hasLineCredentials } from "./account-helpers.js";
import type { LineProbeResult, LineProbeWebhookState, ResolvedLineAccount } from "./types.js";

const collectLineCredentialIssues = createDependentCredentialStatusIssueCollector({
  channel: "line",
  dependencySourceKey: "tokenSource",
  missingPrimaryMessage: "LINE channel access token not configured",
  missingDependentMessage: "LINE channel secret not configured",
});

function readProbeWebhookState(probe: unknown): LineProbeWebhookState | undefined {
  if (!isRecord(probe) || !isRecord(probe.webhook)) {
    return undefined;
  }
  const { status } = probe.webhook;
  return status === "active" || status === "disabled" || status === "unset"
    ? { status }
    : undefined;
}

export function describeLineWebhookDelivery(params: {
  webhook: LineProbeWebhookState | undefined;
}): { message: string; fix: string } | undefined {
  const { webhook } = params;
  if (!webhook || webhook.status === "active") {
    return undefined;
  }
  const consoleTab = "the channel's Messaging API tab in the LINE Developers Console";
  return webhook.status === "disabled"
    ? {
        message:
          "LINE is not delivering webhook events: this channel's webhook URL is registered but switched off.",
        fix: `turn Use webhook on in ${consoleTab}`,
      }
    : {
        message:
          "LINE is not delivering webhook events: this channel has no webhook URL registered.",
        fix: `register your gateway's public HTTPS URL for the route in channels.line.webhookPath (default /line/webhook) in ${consoleTab}, then turn Use webhook on`,
      };
}

export const lineStatusAdapter: NonNullable<
  ChannelPlugin<ResolvedLineAccount, LineProbeResult>["status"]
> = createComputedAccountStatusAdapter<ResolvedLineAccount, LineProbeResult>({
  defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
  collectStatusIssues: (accounts) => [
    ...collectLineCredentialIssues(accounts),
    ...collectIssuesForEnabledAccounts({
      accounts,
      readAccount: (account) => (account.configured === false ? null : account),
      collectIssues: ({ account, accountId, issues }) => {
        const delivery = describeLineWebhookDelivery({
          webhook: readProbeWebhookState(account.probe),
        });
        if (delivery) {
          issues.push({ channel: "line", accountId, kind: "config", ...delivery });
        }
      },
    }),
  ],
  buildChannelSummary: ({ snapshot }) => buildTokenChannelStatusSummary(snapshot),
  probeAccount: async ({ account, timeoutMs }) =>
    await (await import("./probe.js")).probeLineBot(account.channelAccessToken, timeoutMs),
  resolveAccountSnapshot: ({ account, probe }) => ({
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: hasLineCredentials(account),
    extra: {
      tokenSource: account.tokenSource,
      signingSecretSource: account.signingSecretSource,
      tokenStatus: account.tokenStatus,
      signingSecretStatus: account.signingSecretStatus,
      mode: "webhook",
      ...(probe?.quota ? { quota: probe.quota } : {}),
    },
  }),
});

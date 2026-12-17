import type { AuthTestResponse } from "@slack/web-api";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";

export function formatSlackBotTokenIdentityWarning(params: {
  auth: Pick<AuthTestResponse, "bot_id" | "user_id">;
  accountId?: string | null;
}): string | undefined {
  const userId = params.auth.user_id?.trim();
  const botId = params.auth.bot_id?.trim();
  if (!userId || botId) {
    return undefined;
  }
  const accountId = params.accountId?.trim() || "default";
  const tokenPath =
    accountId === "default"
      ? "channels.slack.botToken, channels.slack.accounts.default.botToken, or SLACK_BOT_TOKEN"
      : `channels.slack.accounts.${accountId}.botToken`;
  return `Slack auth.test identified account "${accountId}" as user ${userId} without bot_id. ${tokenPath} appears to contain a user token; replace it with a Bot User OAuth Token. Until replaced, explicit bot-mention detection is disabled and required-mention channels ignore messages.`;
}

function createSlackTokenResolver(defaultPath: string) {
  return (raw?: unknown, path = defaultPath): string | undefined =>
    normalizeResolvedSecretInputString({ value: raw, path });
}

export const resolveSlackBotToken = createSlackTokenResolver("channels.slack.botToken");
export const resolveSlackAppToken = createSlackTokenResolver("channels.slack.appToken");
export const resolveSlackUserToken = createSlackTokenResolver("channels.slack.userToken");

import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { isSlackSetupAccountConfigured } from "./account-configured.js";
import type { ResolvedSlackAccount } from "./accounts.js";
import { slackBaseConfigAdapter } from "./config-adapter.js";
import { SlackChannelConfigSchema } from "./config-schema.js";
import { slackSetupContract, createSlackSetupWizardProxy } from "./setup-core.js";
import { describeSlackSetupAccount, SLACK_CHANNEL } from "./setup-shared.js";

export const slackSetupPlugin: ChannelPlugin<ResolvedSlackAccount> = {
  id: SLACK_CHANNEL,
  meta: {
    id: SLACK_CHANNEL,
    label: "Slack",
    selectionLabel: "Slack (Socket Mode)",
    detailLabel: "Slack Bot",
    docsPath: "/channels/slack",
    docsLabel: "slack",
    blurb: "supported (Socket Mode).",
    systemImage: "number",
    markdownCapable: true,
    preferSessionLookupForAnnounceTarget: true,
  },
  setupWizard: createSlackSetupWizardProxy(() => import("./setup-surface.js")),
  capabilities: {
    chatTypes: ["direct", "channel", "thread"],
    reactions: true,
    threads: true,
    media: true,
    // Slack's per-file maximum. Outbound stays on the per-kind defaults: uploads buffer the file.
    mediaMaxMb: { inbound: 1024 },
    nativeCommands: true,
  },
  commands: {
    nativeCommandsAutoEnabled: false,
    nativeSkillsAutoEnabled: false,
    resolveNativeCommandName: ({ commandKey, defaultName }) =>
      commandKey === "status" ? "agentstatus" : defaultName,
  },
  streaming: {
    blockStreamingCoalesceDefaults: { minChars: 1500, idleMs: 1000 },
  },
  reload: {
    configPrefixes: ["channels.slack", "approvals.plugin.slack"],
    noopPrefixes: [
      "messages.inbound",
      "messages.ackReactionScope",
      "agents.defaults.mediaMaxMb",
      ...["channels.slack", "channels.slack.accounts.*"].flatMap((prefix) =>
        [
          "dm.enabled",
          "dm.groupEnabled",
          "dm.groupChannels",
          "dmPolicy",
          "allowFrom",
          "groupPolicy",
          "requireMention",
          "requireExplicitBotMention",
          "implicitMentions",
          "allowBots",
          "botLoopProtection",
          "replyToMode",
          "replyToModeByChatType",
          "thread",
          "historyLimit",
          "dmHistoryLimit",
          "dms",
          "textChunkLimit",
          "mediaMaxMb",
          "streaming",
          "typingReaction",
          "ackReaction",
          "unfurlLinks",
          "unfurlMedia",
          "reactionNotifications",
          "reactionAllowlist",
          "channels.*.enabled",
          "channels.*.requireMention",
          "channels.*.requireExplicitBotMention",
          "channels.*.ignoreOtherMentions",
          "channels.*.replyToMode",
          "channels.*.users",
          "channels.*.allowBots",
          "channels.*.botLoopProtection",
          "channels.*.skills",
          "channels.*.systemPrompt",
          "channels.*.tools",
          "channels.*.toolsBySender",
        ].map((key) => `${prefix}.${key}`),
      ),
    ],
  },
  configSchema: SlackChannelConfigSchema,
  config: {
    ...slackBaseConfigAdapter,
    hasConfiguredState: ({ env }) =>
      ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN", "SLACK_USER_TOKEN"].some(
        (key) => typeof env?.[key] === "string" && env[key]?.trim().length > 0,
      ),
    isConfigured: isSlackSetupAccountConfigured,
    describeAccount: describeSlackSetupAccount,
  },
  setupContract: slackSetupContract,
};

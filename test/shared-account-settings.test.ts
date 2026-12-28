import { describe, expect, it } from "vitest";
import { clickClackSetupContract } from "../extensions/clickclack/src/setup-core.js";
import { googlechatSetupContract } from "../extensions/googlechat/src/setup-core.js";
import { ircSetupContract } from "../extensions/irc/src/setup-core.js";
import { nextcloudTalkSetupContract } from "../extensions/nextcloud-talk/src/setup-core.js";
import { slackSetupContract } from "../extensions/slack/src/setup-core.js";
import { zaloSetupContract } from "../extensions/zalo/src/setup-core.js";
import { moveSingleAccountChannelSectionToDefaultAccount } from "../src/channels/plugins/setup-helpers.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";

const sharedSettings = {
  dmPolicy: "allowlist",
  allowFrom: ["owner"],
  groupPolicy: "allowlist",
  groupAllowFrom: ["owner"],
  dm: { enabled: false },
  groups: { team: { enabled: true } },
  rooms: { team: { enabled: true } },
  actions: { reactions: false },
  threadBindings: { enabled: false },
  allowBots: false,
  reactionNotifications: "off",
  mediaMaxMb: 5,
  streaming: { mode: "off" },
  replyToMode: "off",
  textChunkLimit: 1000,
  responsePrefix: "Bot:",
  defaultTo: "team",
};

describe("shared channel settings with named accounts", () => {
  it.each([
    {
      channel: "clickclack",
      setupSurface: clickClackSetupContract,
      accountFields: { name: "Main", token: "token", tokenFile: "token.txt" },
    },
    {
      channel: "googlechat",
      setupSurface: googlechatSetupContract,
      accountFields: {
        name: "Main",
        webhookPath: "/webhook",
        webhookUrl: "https://bot.example.com/webhook",
      },
    },
    {
      channel: "irc",
      setupSurface: ircSetupContract,
      accountFields: { name: "Main", password: "password" },
    },
    {
      channel: "nextcloud-talk",
      setupSurface: nextcloudTalkSetupContract,
      accountFields: { name: "Main", webhookPath: "/webhook" },
    },
    {
      channel: "slack",
      setupSurface: slackSetupContract,
      accountFields: {
        name: "Main",
        botToken: "bot-token",
        appToken: "app-token",
        webhookPath: "/webhook",
      },
    },
    {
      channel: "zalo",
      setupSurface: zaloSetupContract,
      accountFields: {
        name: "Main",
        botToken: "bot-token",
        tokenFile: "token.txt",
        webhookSecret: "webhook-secret",
        webhookPath: "/webhook",
        webhookUrl: "https://bot.example.com/webhook",
      },
    },
  ])(
    "stay in place when $channel gets another account",
    ({ channel, setupSurface, accountFields }) => {
      const cfg: OpenClawConfig = {
        channels: {
          [channel]: { ...sharedSettings, ...accountFields, accounts: { work: { enabled: true } } },
        },
      };
      const next = moveSingleAccountChannelSectionToDefaultAccount({
        cfg,
        channelKey: channel,
        setupSurface,
      });
      expect(next.channels?.[channel]).toEqual({
        ...sharedSettings,
        accounts: { work: { enabled: true, ...accountFields } },
      });
    },
  );
});

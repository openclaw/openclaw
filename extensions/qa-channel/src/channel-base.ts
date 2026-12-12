import { channelMediaLimitReloadPrefixes } from "openclaw/plugin-sdk/account-helpers";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { defineChannelSetupContract } from "openclaw/plugin-sdk/channel-setup";
import { patchScopedAccountConfig } from "openclaw/plugin-sdk/setup";
import {
  listQaChannelAccountIds,
  resolveDefaultQaChannelAccountId,
  resolveQaChannelAccount,
  type ResolvedQaChannelAccount,
} from "./accounts.js";
import { qaChannelPluginConfigSchema } from "./config-schema.js";
import type { CoreConfig } from "./types.js";

export const QA_CHANNEL_ID = "qa-channel" as const;

// qa-channel is synthetic and never in the bundled chat-meta catalog; it owns
// its metadata instead of spreading a lookup that could only ever be undefined.
export const qaChannelRuntimeMeta = {
  id: QA_CHANNEL_ID,
  label: "QA Channel",
  selectionLabel: "QA Channel",
  docsPath: "/channels/qa-channel",
  blurb: "Synthetic QA channel for OpenClaw QA runs.",
};

type QaChannelPluginBase = Pick<
  ChannelPlugin<ResolvedQaChannelAccount>,
  "id" | "meta" | "capabilities" | "reload" | "configSchema" | "setupContract" | "config"
>;

export function createQaChannelPluginBase(): QaChannelPluginBase {
  return {
    id: QA_CHANNEL_ID,
    meta: qaChannelRuntimeMeta,
    capabilities: {
      chatTypes: ["direct", "group"],
    },
    reload: {
      configPrefixes: ["channels.qa-channel"],
      noopPrefixes: channelMediaLimitReloadPrefixes("qa-channel"),
    },
    configSchema: qaChannelPluginConfigSchema,
    setupContract: defineChannelSetupContract({
      fields: {
        baseUrl: {
          kind: "string",
          cli: { flags: "--base-url <url>", description: "QA channel base URL" },
        },
        botUserId: {
          kind: "string",
          cli: { flags: "--bot-user-id <id>", description: "QA channel bot user id" },
        },
        botDisplayName: {
          kind: "string",
          cli: { flags: "--bot-display-name <name>", description: "QA channel bot display name" },
        },
      },
      adapter: {
        applyAccountConfig: ({ cfg, accountId, input }) => {
          const patch: Record<string, unknown> = {};
          for (const key of ["baseUrl", "botUserId", "botDisplayName"] as const) {
            if (typeof input[key] === "string") {
              patch[key] = input[key];
            }
          }
          return patchScopedAccountConfig({
            cfg,
            channelKey: "qa-channel",
            accountId,
            patch,
            ensureChannelEnabled: false,
            ensureAccountEnabled: false,
          });
        },
      },
    }),
    config: {
      listAccountIds: (cfg) => listQaChannelAccountIds(cfg as CoreConfig),
      resolveAccount: (cfg, accountId) =>
        resolveQaChannelAccount({ cfg: cfg as CoreConfig, accountId }),
      defaultAccountId: (cfg) => resolveDefaultQaChannelAccountId(cfg as CoreConfig),
      isConfigured: (account) => account.configured,
      resolveAllowFrom: ({ cfg, accountId }) =>
        resolveQaChannelAccount({ cfg: cfg as CoreConfig, accountId }).config.allowFrom,
      resolveDefaultTo: ({ cfg, accountId }) =>
        resolveQaChannelAccount({ cfg: cfg as CoreConfig, accountId }).config.defaultTo,
    },
  };
}

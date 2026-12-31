import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
  resolveAccountKey,
} from "openclaw/plugin-sdk/account-resolution";
import type {
  OpenClawConfig,
  SlackAccountConfig,
  SlackChannelConfig,
} from "openclaw/plugin-sdk/config-contracts";
import {
  createSetupTranslator,
  parseMentionOrPrefixedId,
  patchChannelConfigForAccount,
} from "openclaw/plugin-sdk/setup-runtime";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { isSlackSetupAccountConfigured } from "./account-configured.js";
import type { ResolvedSlackAccount } from "./accounts.js";
import { DEFAULT_SLACK_SUGGESTED_PROMPTS } from "./channel-meta.js";
import { mergeSlackBoundChannelEntries } from "./channel-policy-state.js";

export const SLACK_CHANNEL = "slack" as const;

export function buildSlackAllowFromPrompt() {
  const t = createSetupTranslator();
  return {
    helpTitle: t("wizard.slack.allowlistTitle"),
    helpLines: [
      t("wizard.slack.allowlistIntro"),
      t("wizard.slack.examples"),
      "- U12345678",
      "- @alice",
      t("wizard.slack.multipleEntries"),
      t("wizard.channels.docs", { link: formatDocsLink("/channels/slack", "slack") }),
    ],
    message: t("wizard.slack.allowFromPrompt"),
    placeholder: "@alice, U12345678",
    invalidWithoutCredentialNote: t("wizard.slack.allowFromInvalidWithoutToken"),
    parseId: (value: string) =>
      parseMentionOrPrefixedId({
        value,
        mentionPattern: /^<@([A-Z0-9]+)>$/i,
        prefixPattern: /^(slack:|user:)/i,
        idPattern: /^[A-Z][A-Z0-9]+$/i,
        normalizeId: (id) => id.toUpperCase(),
      }),
  };
}

export function buildSlackManifest() {
  const manifest = {
    display_information: {
      name: "OpenClaw",
      description: "OpenClaw app for OpenClaw",
    },
    features: {
      bot_user: {
        display_name: "OpenClaw",
        always_online: true,
      },
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      agent_view: {
        agent_description: "OpenClaw connects Slack Agent View conversations to OpenClaw agents.",
        suggested_prompts: DEFAULT_SLACK_SUGGESTED_PROMPTS,
      },
      slash_commands: [
        {
          command: "/openclaw",
          description: "Send a message to OpenClaw",
          should_escape: false,
        },
      ],
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read",
          "assistant:write",
          "channels:history",
          "channels:manage",
          "channels:read",
          "channels:write.invites",
          "chat:write",
          "commands",
          "emoji:read",
          "files:read",
          "files:write",
          "groups:history",
          "groups:read",
          "im:history",
          "im:read",
          "im:write",
          "mpim:history",
          "mpim:read",
          "mpim:write",
          "pins:read",
          "pins:write",
          "reactions:read",
          "reactions:write",
          "usergroups:read",
          "users:read",
        ],
      },
    },
    settings: {
      socket_mode_enabled: true,
      event_subscriptions: {
        bot_events: [
          "app_home_opened",
          "app_mention",
          "app_context_changed",
          "agent_session_stopped",
          "agent_session_title_changed",
          "channel_rename",
          "member_joined_channel",
          "member_left_channel",
          "message.channels",
          "message.groups",
          "message.im",
          "message.mpim",
          "pin_added",
          "pin_removed",
          "reaction_added",
          "reaction_removed",
        ],
      },
    },
  };
  return JSON.stringify(manifest, null, 2);
}

export function buildSlackSetupLines(): string[] {
  return [
    "1) Slack API -> Create App -> From scratch or a transport-specific manifest",
    "2) Install App to workspace to get the xoxb- bot token",
    "3) Socket Mode: enable it and create an app-level token (xapp-...)",
    "4) HTTP: configure a public HTTPS Request URL and copy the app Signing Secret",
    "5) Enable Event Subscriptions for message, App Home, and Agent View events",
    "6) App Home -> enable the Home tab, Messages tab for DMs, and Agent View",
    "Tip: Socket Mode can use SLACK_BOT_TOKEN + SLACK_APP_TOKEN in your env.",
    `Docs: ${formatDocsLink("/channels/slack", "slack")}`,
  ];
}

export function setSlackChannelAllowlist(
  cfg: OpenClawConfig,
  accountId: string,
  channelKeys: string[],
  existingChannels: NonNullable<SlackAccountConfig["channels"]> = {},
  resolved: ReadonlyMap<string, string> = new Map(),
): OpenClawConfig {
  const selected = new Set(channelKeys);
  const channels = new Map(
    Object.entries(existingChannels).filter(
      ([key, rule]) => selected.has(key) || rule.enabled === false,
    ),
  );
  for (const input of selected.keys()) {
    const saved = channels.get(input);
    channels.set(
      input,
      saved?.enabled === false ? { ...saved, enabled: true } : (saved ?? { enabled: true }),
    );
  }
  const bindings = new Map(
    [...channels.keys()].flatMap((key): [string, string][] => {
      const id = resolved.get(key);
      return id ? [[key, id]] : [];
    }),
  );
  const merged = mergeSlackBoundChannelEntries(Object.fromEntries(channels), bindings) ?? {};
  return patchSlackChannelAccess(cfg, accountId, {
    channels: Object.fromEntries(
      [...channels].map(([key, rule]): [string, SlackChannelConfig] => {
        const id = bindings.get(key);
        return [id ?? key, merged[id?.toUpperCase() ?? key] ?? rule];
      }),
    ),
  });
}

export type SlackChannelAllowlist = {
  entries: string[];
  preserveRules: boolean;
  bindings?: ReadonlyMap<string, string>;
};

export function patchSlackChannelAccess(
  cfg: OpenClawConfig,
  accountId: string,
  patch: Pick<SlackAccountConfig, "channels" | "groupPolicy">,
): OpenClawConfig {
  const accounts = cfg.channels?.slack?.accounts;
  const accountKey = resolveAccountKey(accounts, accountId);
  const account = accountKey === undefined ? undefined : accounts?.[accountKey];
  return patchChannelConfigForAccount({
    cfg,
    channel: SLACK_CHANNEL,
    accountId,
    patch:
      normalizeAccountId(accountId) === DEFAULT_ACCOUNT_ID &&
      accountKey &&
      account &&
      (Object.hasOwn(account, "channels") ||
        Object.keys(patch).every((field) => Object.hasOwn(account, field)))
        ? { accounts: { ...accounts, [accountKey]: { ...account, ...patch } } }
        : patch,
  });
}

export function describeSlackSetupAccount(account: ResolvedSlackAccount) {
  return describeAccountSnapshot({
    account,
    configured: isSlackSetupAccountConfigured(account),
    extra: {
      botTokenSource: account.botTokenSource,
      appTokenSource: account.appTokenSource,
      ...(account.identity === "user"
        ? { identity: account.identity, userTokenSource: account.userTokenSource }
        : {}),
    },
  });
}

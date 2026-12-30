import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
  resolveAccountKey,
} from "openclaw/plugin-sdk/account-resolution";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { patchTopLevelChannelConfigSection } from "openclaw/plugin-sdk/setup";
import {
  createSetupTranslator,
  parseMentionOrPrefixedId,
  patchChannelConfigForAccount,
} from "openclaw/plugin-sdk/setup-runtime";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { isSlackSetupAccountConfigured } from "./account-configured.js";
import { mergeSlackAccountConfig, type ResolvedSlackAccount } from "./accounts.js";
import { DEFAULT_SLACK_SUGGESTED_PROMPTS } from "./channel-meta.js";
import {
  assertEnterpriseSlackPolicyConfig,
  type SlackInstallationIdentity,
} from "./monitor/enterprise-install.js";
import type { SlackChannelResolution } from "./resolve-channels.js";
import { parseSlackTarget, type SlackTarget } from "./target-parsing.js";

export const SLACK_CHANNEL = "slack" as const;

export type SlackSetupChannelAllowlist = {
  entries: string[];
  resolved: SlackChannelResolution[];
  installationIdentity?: SlackInstallationIdentity;
};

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

export function patchSlackSetupAccount(
  cfg: OpenClawConfig,
  accountId: string,
  patch: Record<string, unknown>,
): OpenClawConfig {
  const normalizedAccountId = normalizeAccountId(accountId);
  const accounts = cfg.channels?.slack?.accounts;
  const accountKey = resolveAccountKey(accounts, normalizedAccountId);
  const account = accountKey === undefined ? undefined : accounts?.[accountKey];
  const writeRoot =
    normalizedAccountId === DEFAULT_ACCOUNT_ID &&
    Object.keys(patch).every((field) => !Object.hasOwn(account ?? {}, field));
  if (accountKey !== undefined && account && !writeRoot) {
    return patchTopLevelChannelConfigSection({
      cfg,
      channel: SLACK_CHANNEL,
      patch: {
        enabled: true,
        accounts: {
          ...accounts,
          [accountKey]: { ...account, enabled: account.enabled ?? true, ...patch },
        },
      },
    });
  }
  return patchChannelConfigForAccount({
    cfg,
    channel: SLACK_CHANNEL,
    accountId: normalizedAccountId,
    patch,
  });
}

export function setSlackChannelAllowlist(
  cfg: OpenClawConfig,
  accountId: string,
  channelKeys: string[],
  resolved: SlackChannelResolution[],
  installationIdentity?: SlackInstallationIdentity,
): OpenClawConfig {
  const previous = mergeSlackAccountConfig(cfg, normalizeAccountId(accountId)).channels ?? {};
  const previousEntries = Object.entries(previous);
  const additions = channelKeys.filter((key) => !Object.hasOwn(previous, key));
  const channels = new Map(
    previousEntries.filter(([key, entry]) => entry.enabled === false || channelKeys.includes(key)),
  );
  if (additions.length === 0) {
    return patchSlackSetupAccount(cfg, accountId, { channels: Object.fromEntries(channels) });
  }
  const targets = new Map<string, SlackTarget>();
  for (const entry of resolved) {
    const target = entry.resolved && entry.id ? parseSlackTarget(entry.id) : undefined;
    if (target) {
      targets.set(entry.input, target);
    }
  }
  const unresolved = [...new Set([...Object.keys(previous), ...channelKeys])].filter(
    (key) => key !== "*" && !targets.has(key),
  );
  if (unresolved.length > 0) {
    throw new Error(
      `Could not identify these Slack channels: ${unresolved.join(", ")}. Channel access changes were not saved. Check the channel names and Slack access, then try again. ${formatDocsLink("/channels/slack/access-control", "Learn more")}`,
    );
  }
  const workspaceId =
    installationIdentity?.kind === "workspace"
      ? installationIdentity.teamId.toLowerCase()
      : undefined;
  for (const input of additions) {
    const target = targets.get(input);
    const overlapping = previousEntries.filter(([key]) => {
      const saved = targets.get(key);
      const savedTeam = saved?.teamId?.toLowerCase() ?? workspaceId;
      const selectedTeam = target?.teamId?.toLowerCase() ?? workspaceId;
      return (
        saved &&
        target &&
        saved.id.toLowerCase() === target.id.toLowerCase() &&
        (!savedTeam || !selectedTeam || savedTeam === selectedTeam)
      );
    });
    if (overlapping.length > 1) {
      throw new Error(
        `Several saved rules apply to ${input}. Channel access changes were not saved. Edit the channel settings directly instead of combining the rules. ${formatDocsLink("/channels/slack/access-control", "Learn more")}`,
      );
    }
    const saved = overlapping[0];
    if (
      saved?.[1].enabled === false ||
      (saved &&
        channels.has(saved[0]) &&
        targets.get(saved[0])?.normalized.toLowerCase() === target?.normalized.toLowerCase())
    ) {
      continue;
    }
    channels.set(target?.raw ?? input, saved?.[1] ?? { enabled: true });
  }
  const next = patchSlackSetupAccount(cfg, accountId, { channels: Object.fromEntries(channels) });
  if (installationIdentity?.kind !== "workspace") {
    try {
      assertEnterpriseSlackPolicyConfig({
        accountId,
        config:
          installationIdentity?.kind === "enterprise"
            ? mergeSlackAccountConfig(next, normalizeAccountId(accountId))
            : {
                channels: Object.fromEntries(
                  [...channels].filter(([key]) => !Object.hasOwn(previous, key)),
                ),
              },
      });
    } catch {
      throw new Error(
        `Could not verify these Slack channel rules for the workspace. Channel access changes were not saved. Enterprise Grid channels need workspace-qualified IDs (team:<team-id>:channel:<channel-id>); otherwise check Slack access and try again. ${formatDocsLink("/channels/slack/access-control", "Learn more")}`,
      );
    }
  }
  return next;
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

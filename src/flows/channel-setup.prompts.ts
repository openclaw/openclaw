import { formatDocsLink } from "../../packages/terminal-core/src/links.js";
import { resolveChannelAllowFrom } from "../channels/account-resolution.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import { getChannelSetupPlugin } from "../channels/plugins/setup-registry.js";
import type {
  ChannelSetupPlugin,
  ChannelSetupWizardAdapter,
  SetupChannelsOptions,
} from "../channels/plugins/setup-wizard-types.js";
import { formatCliCommand } from "../cli/command-format.js";
import {
  formatCommandOwnerFromChannelSender,
  hasConfiguredCommandOwners,
} from "../commands/doctor-command-owner.js";
import type { ChannelChoice } from "../commands/onboard-types.js";
import { parseAccountQualifiedCommandOwner } from "../config/command-owner-selectors.js";
import type { DmPolicy } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isUnresolvedSecretInputError } from "../config/types.secrets.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/session-key.js";
import { t } from "../wizard/i18n/index.js";
import type { WizardPrompter, WizardSelectOption } from "../wizard/prompts.js";

type ConfiguredChannelAction = "update" | "disable" | "delete" | "skip";

export function formatAccountLabel(accountId: string): string {
  return accountId === DEFAULT_ACCOUNT_ID ? "default (primary)" : accountId;
}

export async function maybeConfigureCommandOwner(params: {
  cfg: OpenClawConfig;
  channels: Array<{
    id: ChannelChoice;
    label: string;
    accountId: string;
    plugin?: ChannelSetupPlugin;
  }>;
  prompter: WizardPrompter;
  operatorProfile?: SetupChannelsOptions["operatorProfile"];
}): Promise<OpenClawConfig> {
  const { cfg, channels, prompter, operatorProfile } = params;
  if (hasConfiguredCommandOwners(cfg) || channels.length === 0) {
    return cfg;
  }
  await prompter.note(
    t("wizard.channels.commandOwnerHelp"),
    t("wizard.channels.commandOwnerTitle"),
  );
  const configure = await prompter.select<"setup" | "skip">({
    message: t("wizard.channels.commandOwnerSetup"),
    options: [
      { value: "setup", label: t("wizard.channels.commandOwnerOwnAccount") },
      { value: "skip", label: t("common.skipForNow") },
    ],
    initialValue: "skip",
  });
  if (configure !== "setup") {
    return cfg;
  }
  const channelId =
    channels.length === 1
      ? channels[0]!.id
      : await prompter.select({
          message: t("wizard.channels.commandOwnerChannel"),
          options: channels
            .toSorted((a, b) => a.label.localeCompare(b.label))
            .map(({ id, label }) => ({ value: id, label })),
        });
  const channel = channels.find(({ id }) => id === channelId)!;
  const plugin = channel.plugin ?? getChannelSetupPlugin(channel.id);
  const allowFrom =
    plugin &&
    (await resolveChannelAllowFrom({ plugin, cfg, accountId: channel.accountId }).catch((error) => {
      if (!isUnresolvedSecretInputError(error)) {
        throw error;
      }
      return undefined;
    }));
  const onlyEntry = allowFrom?.length === 1 ? String(allowFrom[0]) : "*";
  const onlySender = /[\s*:]/.test(onlyEntry) ? undefined : onlyEntry;
  const id = (
    await prompter.text({
      message: t("wizard.channels.commandOwnerUserId", { label: channel.label }),
      ...(onlySender ? { initialValue: onlySender } : {}),
      validate: (value) =>
        !value.trim() || /[\s*]/.test(value.trim())
          ? t("wizard.channels.commandOwnerInvalidId")
          : undefined,
    })
  ).trim();
  const owner = formatCommandOwnerFromChannelSender({
    channel: channel.id,
    accountId: channel.accountId,
    id,
  });
  if (!owner) {
    return cfg;
  }
  const confirmed = await prompter.confirm({
    message: t("wizard.channels.commandOwnerConfirm", { owner }),
    initialValue: false,
  });
  if (!confirmed) {
    return cfg;
  }
  if (
    operatorProfile &&
    (await prompter.confirm({
      message: t("wizard.channels.commandOwnerLinkProfile", {
        owner,
        profile: operatorProfile.label,
      }),
      initialValue: true,
    }))
  ) {
    operatorProfile.onLink({
      channelId: channel.id,
      accountId: channel.accountId,
      senderId: parseAccountQualifiedCommandOwner(owner)!.senderId,
    });
  }
  return { ...cfg, commands: { ...cfg.commands, ownerAllowFrom: [owner] } };
}

export async function promptConfiguredAction(params: {
  prompter: WizardPrompter;
  label: string;
  supportsDisable: boolean;
  supportsDelete: boolean;
}): Promise<ConfiguredChannelAction> {
  const { prompter, label, supportsDisable, supportsDelete } = params;
  const options: Array<WizardSelectOption<ConfiguredChannelAction>> = [
    {
      value: "update",
      label: t("wizard.channels.modifySettings"),
    },
    ...(supportsDisable
      ? [
          {
            value: "disable" as const,
            label: t("wizard.channels.disableKeepConfig"),
          },
        ]
      : []),
    ...(supportsDelete
      ? [
          {
            value: "delete" as const,
            label: t("wizard.channels.deleteConfig"),
          },
        ]
      : []),
    {
      value: "skip",
      label: t("wizard.channels.skipLeaveAsIs"),
    },
  ];
  return await prompter.select({
    message: t("wizard.channels.configuredAction", { label }),
    options,
    initialValue: "update",
  });
}

export async function promptRemovalAccountId(params: {
  cfg: OpenClawConfig;
  prompter: WizardPrompter;
  label: string;
  channel: ChannelChoice;
  plugin?: ChannelSetupPlugin;
}): Promise<string> {
  const { cfg, prompter, label, channel } = params;
  const plugin = params.plugin ?? getChannelSetupPlugin(channel);
  if (!plugin) {
    return DEFAULT_ACCOUNT_ID;
  }
  const accountIds = plugin.config.listAccountIds(cfg).filter(Boolean);
  const defaultAccountId = resolveChannelDefaultAccountId({ plugin, cfg, accountIds });
  if (accountIds.length <= 1) {
    return defaultAccountId;
  }
  const selected = await prompter.select({
    message: t("wizard.channels.account", { label }),
    options: accountIds.map((accountId) => ({
      value: accountId,
      label: formatAccountLabel(accountId),
    })),
    initialValue: defaultAccountId,
  });
  return normalizeAccountId(selected) ?? defaultAccountId;
}

export async function maybeConfigureDmPolicies(params: {
  cfg: OpenClawConfig;
  selection: ChannelChoice[];
  prompter: WizardPrompter;
  accountIdsByChannel?: Map<ChannelChoice, string>;
  resolveAdapter: (channel: ChannelChoice) => ChannelSetupWizardAdapter | undefined;
}): Promise<OpenClawConfig> {
  const { selection, prompter, accountIdsByChannel } = params;
  const dmPolicies = selection
    .map((channel) => params.resolveAdapter(channel)?.dmPolicy)
    .filter((policy) => policy !== undefined);
  if (dmPolicies.length === 0) {
    return params.cfg;
  }

  const wants = await prompter.confirm({
    message: t("wizard.channels.configureDmPolicies"),
    initialValue: false,
  });
  if (!wants) {
    return params.cfg;
  }

  let cfg = params.cfg;
  for (const policy of dmPolicies) {
    const accountId = accountIdsByChannel?.get(policy.channel);
    const { policyKey, allowFromKey } = policy.resolveConfigKeys?.(cfg, accountId) ?? {
      policyKey: policy.policyKey,
      allowFromKey: policy.allowFromKey,
    };
    await prompter.note(
      [
        t("wizard.channels.dmPolicyDefault"),
        t("wizard.channels.dmPolicyApprove", {
          command: formatCliCommand(`openclaw pairing approve ${policy.channel} <code>`),
        }),
        t("wizard.channels.dmPolicyAllowlist", { allowFromKey, policyKey }),
        t("wizard.channels.dmPolicyOpen", { allowFromKey, policyKey }),
        t("wizard.channels.dmPolicyMultiUser", {
          command: formatCliCommand('openclaw config set session.dmScope "per-channel-peer"'),
        }),
        t("wizard.channels.docs", {
          link: formatDocsLink("/channels/pairing", "channels/pairing"),
        }),
      ].join("\n"),
      t("wizard.channels.dmAccessTitle", { label: policy.label }),
    );
    const nextPolicy = await prompter.select<DmPolicy>({
      message: t("wizard.channels.dmPolicy", { label: policy.label }),
      options: [
        { value: "pairing", label: t("wizard.channels.dmPolicyPairing") },
        { value: "allowlist", label: t("wizard.channels.dmPolicyAllowlistOption") },
        { value: "open", label: t("wizard.channels.dmPolicyOpenOption") },
        { value: "disabled", label: t("wizard.channels.dmPolicyDisabledOption") },
      ],
    });
    const current = policy.getCurrent(cfg, accountId);
    if (nextPolicy !== current) {
      cfg = policy.setPolicy(cfg, nextPolicy, accountId);
    }
    if (nextPolicy === "allowlist" && policy.promptAllowFrom) {
      cfg = await policy.promptAllowFrom({
        cfg,
        prompter,
        accountId,
      });
    }
  }

  return cfg;
}

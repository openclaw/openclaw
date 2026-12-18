import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { formatAllowFromLowercase } from "openclaw/plugin-sdk/allow-from";
import {
  adaptScopedAccountAccessor,
  createScopedChannelConfigAdapter,
} from "openclaw/plugin-sdk/channel-config-helpers";
import type { ChannelDoctorAdapter } from "openclaw/plugin-sdk/channel-contract";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { resolveConfiguredFromCredentialStatuses } from "openclaw/plugin-sdk/channel-status";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { inspectDiscordAccount } from "./account-inspect.js";
import {
  isDiscordAccountEnabledForRuntime,
  listDiscordAccountIds,
  mergeDiscordAccountConfig,
  resolveDefaultDiscordAccountId,
  resolveDiscordAccount,
  resolveDiscordAccountAllowFrom,
  resolveDiscordAccountDisabledReason,
  type ResolvedDiscordAccount,
} from "./accounts.js";
import { DiscordChannelConfigSchema } from "./config-schema.js";
import { normalizeCompatibilityConfig } from "./doctor-contract.js";
import { selectDiscordLivePolicyConfig } from "./live-policy-config.js";
import {
  collectRuntimeConfigAssignments,
  secretTargetRegistryEntries,
} from "./secret-config-contract.js";
import {
  collectUnsupportedSecretRefConfigCandidates,
  unsupportedSecretRefSurfacePatterns,
} from "./security-contract.js";
import { discordSecurityAdapter } from "./security.js";
import { deriveLegacySessionChatType } from "./session-contract.js";
import { parseDiscordTarget } from "./target-parsing.js";
import { collectDiscordVoiceModelProfileRefs } from "./voice/model-profile-refs.js";

const DISCORD_CHANNEL = "discord" as const;
const livePolicyConfigPrefixes = Object.keys(selectDiscordLivePolicyConfig({})).flatMap((key) => [
  `channels.discord.${key}`,
  `channels.discord.accounts.*.${key}`,
]);
type DiscordConfigAccessorAccount = {
  allowFrom: string[] | undefined;
  defaultTo: string | undefined;
};

const loadDiscordDoctorModule = createLazyRuntimeModule(() => import("./doctor.js"));

const discordDoctor: ChannelDoctorAdapter = {
  dmAllowFromMode: "topOnly",
  groupModel: "route",
  groupAllowFromFallbackToAllowFrom: false,
  warnOnEmptyGroupSenderAllowlist: false,
  legacyConfigRules: [],
  normalizeCompatibilityConfig,
  collectPreviewWarnings: async (params) =>
    (await loadDiscordDoctorModule()).discordDoctor.collectPreviewWarnings?.(params) ?? [],
  collectMutableAllowlistWarnings: async (params) =>
    (await loadDiscordDoctorModule()).discordDoctor.collectMutableAllowlistWarnings?.(params) ?? [],
  runConfigSequence: async (params) =>
    (await loadDiscordDoctorModule()).discordDoctor.runConfigSequence?.(params) ?? {
      changeNotes: [],
      warningNotes: [],
    },
  repairConfig: async (params) =>
    (await loadDiscordDoctorModule()).discordDoctor.repairConfig?.(params) ?? {
      config: params.cfg,
      changes: [],
    },
};

function resolveDiscordConfigAccessorAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): DiscordConfigAccessorAccount {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultDiscordAccountId(params.cfg),
  );
  const config = mergeDiscordAccountConfig(params.cfg, accountId);
  return {
    allowFrom: resolveDiscordAccountAllowFrom({ cfg: params.cfg, accountId }),
    defaultTo: config.defaultTo,
  };
}

export const discordConfigAdapter = createScopedChannelConfigAdapter<
  ResolvedDiscordAccount,
  DiscordConfigAccessorAccount
>({
  sectionKey: DISCORD_CHANNEL,
  listAccountIds: listDiscordAccountIds,
  resolveAccount: adaptScopedAccountAccessor(resolveDiscordAccount),
  resolveAccessorAccount: resolveDiscordConfigAccessorAccount,
  inspectAccount: adaptScopedAccountAccessor(inspectDiscordAccount),
  defaultAccountId: resolveDefaultDiscordAccountId,
  clearBaseFields: ["token", "name"],
  resolveAllowFrom: (account) => account.allowFrom,
  formatAllowFrom: (allowFrom) =>
    formatAllowFromLowercase({ allowFrom, stripPrefixRe: /^(discord|user|pk):/i }).map((entry) =>
      entry.replace(/^<@!?(\d+)>$/, "$1"),
    ),
  resolveDefaultTo: (account) => account.defaultTo,
});

export function createDiscordPluginBase(params: {
  setupContract: NonNullable<ChannelPlugin<ResolvedDiscordAccount>["setupContract"]>;
  setupWizard?: ChannelPlugin<ResolvedDiscordAccount>["setupWizard"];
}): Pick<
  ChannelPlugin<ResolvedDiscordAccount>,
  | "id"
  | "meta"
  | "setupWizard"
  | "capabilities"
  | "commands"
  | "doctor"
  | "streaming"
  | "reload"
  | "configSchema"
  | "config"
  | "setupContract"
  | "messaging"
  | "security"
  | "secrets"
> {
  return {
    id: DISCORD_CHANNEL,
    setupContract: params.setupContract,
    ...(params.setupWizard ? { setupWizard: params.setupWizard } : {}),
    meta: {
      id: "discord",
      label: "Discord",
      selectionLabel: "Discord (Bot API)",
      detailLabel: "Discord Bot",
      docsPath: "/channels/discord",
      docsLabel: "discord",
      blurb: "very well supported right now.",
      systemImage: "bubble.left.and.bubble.right",
      markdownCapable: true,
      preferSessionLookupForAnnounceTarget: true,
    },
    capabilities: {
      chatTypes: ["direct", "channel", "thread"],
      polls: true,
      reactions: true,
      threads: true,
      media: true,
      tts: {
        voice: {
          synthesisTarget: "voice-note",
        },
      },
      nativeCommands: true,
    },
    commands: {
      nativeCommandsAutoEnabled: true,
      nativeSkillsAutoEnabled: true,
      resolveNativeCommandName: ({ commandKey, defaultName }) =>
        commandKey === "tts" ? "voice" : defaultName,
    },
    doctor: discordDoctor,
    streaming: {
      blockStreamingCoalesceDefaults: { minChars: 1500, idleMs: 1000 },
    },
    reload: {
      configPrefixes: ["channels.discord"],
      noopPrefixes: [
        ...livePolicyConfigPrefixes,
        "messages.inbound",
        "messages.ackReactionScope",
        "channels.modelByChannel",
      ],
    },
    configSchema: DiscordChannelConfigSchema,
    config: {
      ...discordConfigAdapter,
      collectModelProfileRefs: collectDiscordVoiceModelProfileRefs,
      hasConfiguredState: ({ env }) =>
        typeof env?.DISCORD_BOT_TOKEN === "string" && env.DISCORD_BOT_TOKEN.trim().length > 0,
      isEnabled: isDiscordAccountEnabledForRuntime,
      disabledReason: resolveDiscordAccountDisabledReason,
      isConfigured: (account) =>
        resolveConfiguredFromCredentialStatuses(account) ?? Boolean(account.token?.trim()),
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured:
            resolveConfiguredFromCredentialStatuses(account) ?? Boolean(account.token?.trim()),
          extra: {
            tokenSource: account.tokenSource,
            tokenStatus: account.tokenStatus,
          },
        }),
    },
    messaging: {
      deriveLegacySessionChatType,
      directTargetStyle: "user-prefixed",
      inferTargetChatType: ({ to }) => {
        try {
          const parsed = parseDiscordTarget(to, { defaultKind: "channel" });
          return parsed ? (parsed.kind === "user" ? "direct" : "channel") : undefined;
        } catch {
          return undefined;
        }
      },
    },
    security: discordSecurityAdapter,
    secrets: {
      secretTargetRegistryEntries,
      unsupportedSecretRefSurfacePatterns,
      collectUnsupportedSecretRefConfigCandidates,
      collectRuntimeConfigAssignments,
    },
  };
}

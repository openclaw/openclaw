import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import {
  adaptScopedAccountAccessor,
  createScopedChannelConfigAdapter,
} from "openclaw/plugin-sdk/channel-config-helpers";
import { createRestrictSendersChannelSecurity } from "openclaw/plugin-sdk/channel-policy";
import {
  createChannelPluginBase,
  getChatChannelMeta,
  type ChannelPlugin,
} from "openclaw/plugin-sdk/core";
import { normalizeStringifiedEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  listIMessageAccountIds,
  resolveDefaultIMessageAccountId,
  resolveIMessageAccount,
  type ResolvedIMessageAccount,
} from "./accounts.js";
import { IMessageChannelConfigSchema } from "./config-schema.js";
import {
  resolveIMessageAttachmentRoots,
  resolveIMessageRemoteAttachmentRoots,
} from "./media-contract.js";
import { createIMessageSetupWizardProxy } from "./setup-core.js";
import { normalizeIMessageHandle } from "./targets.js";

const IMESSAGE_CHANNEL = "imessage" as const;

export const imessageSetupWizard = createIMessageSetupWizardProxy(
  async () => (await import("./setup-surface.js")).imessageSetupWizard,
);

// Owner and sender entries must compare in the form ingress uses (lowercased emails, E.164 phones).
function formatIMessageAllowFromEntries(allowFrom: Array<string | number>): string[] {
  return normalizeStringifiedEntries(allowFrom).flatMap((entry) => {
    const normalized = entry === "*" ? "*" : normalizeIMessageHandle(entry);
    return normalized ? [normalized] : [];
  });
}

const imessageConfigAdapter = createScopedChannelConfigAdapter<ResolvedIMessageAccount>({
  sectionKey: IMESSAGE_CHANNEL,
  listAccountIds: listIMessageAccountIds,
  resolveAccount: adaptScopedAccountAccessor(resolveIMessageAccount),
  defaultAccountId: resolveDefaultIMessageAccountId,
  clearBaseFields: ["cliPath", "dbPath", "service", "region", "name"],
  resolveAllowFrom: (account: ResolvedIMessageAccount) => account.config.allowFrom,
  formatAllowFrom: formatIMessageAllowFromEntries,
  resolveDefaultTo: (account: ResolvedIMessageAccount) => account.config.defaultTo,
});

export const imessageSecurityAdapter =
  createRestrictSendersChannelSecurity<ResolvedIMessageAccount>({
    channelKey: IMESSAGE_CHANNEL,
    resolveDmPolicy: (account) => account.config.dmPolicy,
    resolveDmAllowFrom: (account) => account.config.allowFrom,
    resolveGroupPolicy: (account) => account.config.groupPolicy,
    surface: "iMessage groups",
    openScope: "any member",
    groupPolicyPath: "channels.imessage.groupPolicy",
    groupAllowFromPath: "channels.imessage.groupAllowFrom",
    mentionGated: false,
    findingTitle: "iMessage security warning",
    policyPathSuffix: "dmPolicy",
  });

export function createIMessagePluginBase(params: {
  setupWizard?: NonNullable<ChannelPlugin<ResolvedIMessageAccount>["setupWizard"]>;
  setupContract: NonNullable<ChannelPlugin<ResolvedIMessageAccount>["setupContract"]>;
}): Pick<
  ChannelPlugin<ResolvedIMessageAccount>,
  | "id"
  | "meta"
  | "setupWizard"
  | "capabilities"
  | "reload"
  | "configSchema"
  | "config"
  | "security"
  | "setupContract"
  | "messaging"
> {
  const base = createChannelPluginBase<ResolvedIMessageAccount>({
    id: IMESSAGE_CHANNEL,
    meta: {
      ...getChatChannelMeta(IMESSAGE_CHANNEL),
      aliases: ["imsg"],
      exposure: { configured: false },
    },
    setupWizard: params.setupWizard,
    reload: { configPrefixes: ["channels.imessage"], noopPrefixes: ["messages.inbound"] },
    configSchema: IMessageChannelConfigSchema,
    security: imessageSecurityAdapter,
    setupContract: params.setupContract,
  });
  return {
    ...base,
    capabilities: {
      chatTypes: ["direct", "group"],
      media: true,
      tts: {
        voice: {
          synthesisTarget: "audio-file",
          audioFileFormats: ["mp3", "caf", "audio/mpeg", "audio/x-caf"],
          preferAudioFileFormat: "caf",
        },
      },
      reactions: true,
      edit: true,
      unsend: true,
      reply: true,
      effects: true,
      groupManagement: true,
    },
    config: {
      ...imessageConfigAdapter,
      isConfigured: (account) => account.configured,
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured: account.configured,
        }),
    },
    messaging: {
      resolveInboundAttachmentRoots: resolveIMessageAttachmentRoots,
      resolveRemoteInboundAttachmentRoots: resolveIMessageRemoteAttachmentRoots,
    },
  };
}

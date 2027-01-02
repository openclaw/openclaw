import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { formatNormalizedAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import {
  adaptScopedAccountAccessor,
  createScopedChannelConfigAdapter,
  createScopedDmSecurityResolver,
} from "openclaw/plugin-sdk/channel-config-helpers";
import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-contract";
import { createChatChannelPlugin, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { identityEntryAuthenticationClassifier } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  createAccountStatusSink,
  createReplyToFanout,
  defineChannelMessageAdapter,
  runPassiveAccountLifecycle,
  type ChannelMessageSendTextContext,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  buildMutableAllowEntryDetector,
  collectStandardAllowlistLists,
  createAllowlistProviderOpenWarningCollector,
  createConditionalWarningCollector,
  createDangerousNameMatchingMutableAllowlistWarningCollector,
} from "openclaw/plugin-sdk/channel-policy";
import { attachChannelToResult } from "openclaw/plugin-sdk/channel-send-result";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-status";
import {
  createChannelDirectoryAdapter,
  createResolvedDirectoryEntriesLister,
} from "openclaw/plugin-sdk/directory-runtime";
import {
  buildProbeChannelStatusSummary,
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import {
  listIrcAccountIds,
  mergeIrcAccountConfig,
  resolveDefaultIrcAccountId,
  resolveIrcAccount,
  type ResolvedIrcAccount,
} from "./accounts.js";
import { IrcChannelConfigSchema } from "./config-schema.js";
import { ircIngressIdentity } from "./ingress-identity.js";
import {
  isChannelTarget,
  looksLikeIrcTargetId,
  normalizeIrcAllowEntry,
  normalizeIrcMessagingTarget,
  resolveIrcOutboundSessionRoute,
} from "./normalize.js";
import { ircLink, ircOutboundBaseAdapter } from "./outbound-base.js";
import {
  resolveIrcGroupMatch,
  resolveIrcGroupRequireMention,
  resolveIrcGroupToolPolicy,
} from "./policy.js";
import { probeIrc } from "./probe.js";
import { collectRuntimeConfigAssignments, secretTargetRegistryEntries } from "./secret-contract.js";
import {
  sendIrcMessages,
  sendMessageIrc as sendIrcMessageText,
  type SendIrcResult,
} from "./send.js";
import { ircSetupContract } from "./setup-core.js";
import { ircSetupWizard } from "./setup-surface.js";
import type { CoreConfig, IrcProbe } from "./types.js";

function ircAccountDetails(account: ResolvedIrcAccount) {
  return {
    host: account.host,
    port: account.port,
    tls: account.tls,
    nick: account.nick,
    passwordSource: account.passwordSource,
    tokenStatus: account.tokenStatus,
  };
}

function toIrcMessageResult({ target, ...result }: SendIrcResult) {
  return {
    ...result,
    target: { kind: "conversation" as const, id: target },
  };
}

async function sendIrcMessage(ctx: ChannelMessageSendTextContext, text = ctx.text) {
  return toIrcMessageResult(
    await sendIrcMessageText(ctx.to, text, {
      cfg: ctx.cfg,
      accountId: ctx.accountId ?? undefined,
      replyTo: ctx.replyToId ?? undefined,
      abortSignal: ctx.signal,
      onPlatformSendDispatch: ctx.onPlatformSendDispatch,
    }),
  );
}

const sendFormattedIrcText: NonNullable<ChannelOutboundAdapter["sendFormattedText"]> = async (
  ctx,
) => {
  const { chunkTextWithMode, resolveChunkMode, resolveTextChunkLimit } =
    await import("openclaw/plugin-sdk/reply-chunking");
  const accountId = ctx.accountId ?? undefined;
  const textLimit =
    ctx.formatting?.textLimit ??
    resolveTextChunkLimit(ctx.cfg, "irc", accountId, {
      fallbackLimit: ircOutboundBaseAdapter.textChunkLimit,
    });
  const chunkMode = ctx.formatting?.chunkMode ?? resolveChunkMode(ctx.cfg, "irc", accountId);
  const nextReplyToId = createReplyToFanout(ctx);
  const results = await sendIrcMessages(
    ctx.to,
    ctx.text,
    {
      cfg: ctx.cfg,
      accountId,
      abortSignal: ctx.abortSignal,
      onPlatformSendDispatch: ctx.onPlatformSendDispatch,
    },
    (preparedText) => {
      const blocks = ctx.formatting?.preserveParagraphs
        ? preparedText.split(/\n{2,}/u)
        : [preparedText];
      return blocks
        .flatMap((block) => chunkTextWithMode(block, textLimit, chunkMode))
        .map((text) => ({
          text,
          replyTo: nextReplyToId(),
        }));
    },
    async (result) => {
      await ctx.onDeliveryResult?.(attachChannelToResult("irc", toIrcMessageResult(result)));
    },
  );
  return results.map((result) => attachChannelToResult("irc", toIrcMessageResult(result)));
};

const ircMessageAdapter = defineChannelMessageAdapter({
  id: "irc",
  durableFinal: {
    capabilities: {
      text: true,
      media: true,
      replyTo: true,
    },
  },
  send: {
    text: sendIrcMessage,
    media: ({ mediaUrl, ...ctx }) =>
      sendIrcMessage(ctx, mediaUrl ? `${ctx.text}\n\nAttachment: ${ircLink(mediaUrl)}` : ctx.text),
  },
});

const isIrcMutableAllowEntry = buildMutableAllowEntryDetector({
  stableIdPattern: /^(?:(?:irc|user):)*[^@]*@/i,
});

const collectIrcMutableAllowlistWarnings =
  createDangerousNameMatchingMutableAllowlistWarningCollector({
    channel: "irc",
    detector: isIrcMutableAllowEntry,
    collectLists: (scope) =>
      collectStandardAllowlistLists(scope, { includeGroups: true, groupField: "allowFrom" }),
  });

const meta = {
  id: "irc",
  label: "IRC",
  selectionLabel: "IRC (Server + Nick)",
  docsPath: "/channels/irc",
  docsLabel: "irc",
  blurb: "classic IRC networks; host, nick, channels.",
  order: 80,
  detailLabel: "IRC",
  systemImage: "number",
  markdownCapable: true,
};

function normalizePairingTarget(raw: string): string {
  const normalized = normalizeIrcAllowEntry(raw);
  if (!normalized) {
    return "";
  }
  return normalized.split(/[!@]/, 1)[0]?.trim() ?? "";
}

const listIrcDirectoryPeersFromConfig = createResolvedDirectoryEntriesLister<ResolvedIrcAccount>({
  kind: "user",
  resolveAccount: adaptScopedAccountAccessor(resolveIrcAccount),
  resolveSources: (account) => [
    account.config.allowFrom ?? [],
    account.config.groupAllowFrom ?? [],
    ...Object.values(account.config.groups ?? {}).map((group) => group.allowFrom ?? []),
  ],
  normalizeId: (entry) => normalizePairingTarget(entry) || null,
});

const listIrcDirectoryGroupsFromConfig = createResolvedDirectoryEntriesLister<ResolvedIrcAccount>({
  kind: "group",
  resolveAccount: adaptScopedAccountAccessor(resolveIrcAccount),
  resolveSources: (account) => [
    account.config.channels ?? [],
    Object.keys(account.config.groups ?? {}),
  ],
  normalizeId: (entry) => {
    const normalized = normalizeIrcMessagingTarget(entry);
    return normalized && isChannelTarget(normalized) ? normalized : null;
  },
});

const ircConfigAdapter = createScopedChannelConfigAdapter<ResolvedIrcAccount, ResolvedIrcAccount>({
  sectionKey: "irc",
  listAccountIds: listIrcAccountIds,
  resolveAccount: adaptScopedAccountAccessor(resolveIrcAccount),
  defaultAccountId: resolveDefaultIrcAccountId,
  clearBaseFields: [
    "name",
    "host",
    "port",
    "tls",
    "nick",
    "username",
    "realname",
    "password",
    "passwordFile",
    "channels",
  ],
  resolveAllowFrom: (account: ResolvedIrcAccount) => account.config.allowFrom,
  formatAllowFrom: (allowFrom) =>
    formatNormalizedAllowFromEntries({
      allowFrom,
      normalizeEntry: normalizeIrcAllowEntry,
    }),
  resolveDefaultTo: (account: ResolvedIrcAccount) => account.config.defaultTo,
});

const resolveIrcDmPolicy = createScopedDmSecurityResolver<ResolvedIrcAccount>({
  channelKey: "irc",
  resolvePolicy: (account) => account.config.dmPolicy,
  resolveAllowFrom: (account) => account.config.allowFrom,
  policyPathSuffix: "dmPolicy",
  classifyEntryAuthentication: identityEntryAuthenticationClassifier(ircIngressIdentity),
  normalizeEntry: (raw) => normalizeIrcAllowEntry(raw),
});

const collectIrcGroupPolicyWarnings =
  createAllowlistProviderOpenWarningCollector<ResolvedIrcAccount>({
    providerConfigPresent: (cfg) => cfg.channels?.irc !== undefined,
    resolveGroupPolicy: (account) => account.config.groupPolicy,
    buildOpenWarning: {
      surface: "IRC channels",
      openBehavior: "allows all channels and senders (mention-gated)",
      remediation: 'Prefer channels.irc.groupPolicy="allowlist" with channels.irc.groups',
    },
  });
const collectIrcOpenGroupFindings = createConditionalWarningCollector.findings({
  collectWarnings: collectIrcGroupPolicyWarnings,
  checkId: "channels.irc.groups.open",
  severity: "warn",
  title: "IRC security warning",
});

const collectIrcSecurityWarnings = (params: { account: ResolvedIrcAccount; cfg: CoreConfig }) => [
  ...collectIrcOpenGroupFindings(params),
  ...(!params.account.config.tls
    ? ["- IRC TLS is disabled (channels.irc.tls=false); traffic and credentials are plaintext."]
    : []),
  ...(params.account.config.nickserv?.register
    ? [
        '- IRC NickServ registration is enabled (channels.irc.nickserv.register=true); this sends "REGISTER" on every connect. Disable after first successful registration.',
      ]
    : []),
  ...(params.account.config.nickserv?.register && !params.account.config.nickserv.password?.trim()
    ? [
        "- IRC NickServ registration is enabled but no NickServ password is resolved; set channels.irc.nickserv.password, channels.irc.nickserv.passwordFile, or IRC_NICKSERV_PASSWORD.",
      ]
    : []),
];

export const ircPlugin: ChannelPlugin<ResolvedIrcAccount, IrcProbe> = createChatChannelPlugin({
  base: {
    id: "irc",
    meta: {
      ...meta,
      quickstartAllowFrom: true,
    },
    setupContract: ircSetupContract,
    setupWizard: ircSetupWizard,
    capabilities: {
      chatTypes: ["direct", "group"],
      media: true,
      blockStreaming: true,
    },
    reload: { configPrefixes: ["channels.irc"], accountScopedRestart: true },
    configSchema: IrcChannelConfigSchema,
    config: {
      ...ircConfigAdapter,
      hasConfiguredState: ({ env }) =>
        typeof env?.IRC_HOST === "string" &&
        env.IRC_HOST.trim().length > 0 &&
        typeof env?.IRC_NICK === "string" &&
        env.IRC_NICK.trim().length > 0,
      isConfigured: (account) => account.configured,
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured: account.configured,
          extra: ircAccountDetails(account),
        }),
    },
    secrets: {
      secretTargetRegistryEntries,
      collectRuntimeConfigAssignments,
    },
    doctor: {
      groupAllowFromFallbackToAllowFrom: false,
      collectMutableAllowlistWarnings: collectIrcMutableAllowlistWarnings,
    },
    groups: {
      resolveRequireMention: ({ cfg, accountId, groupId }) => {
        const account = resolveIrcAccount({ cfg: cfg as CoreConfig, accountId });
        if (!groupId) {
          return true;
        }
        return resolveIrcGroupRequireMention({ groups: account.config.groups, target: groupId });
      },
      resolveToolPolicy: ({
        cfg,
        accountId,
        groupId,
        senderPolicyMode,
        senderId,
        senderName,
        senderUsername,
        senderE164,
      }) => {
        const account = resolveIrcAccount({ cfg: cfg as CoreConfig, accountId });
        if (!groupId) {
          return undefined;
        }
        return resolveIrcGroupToolPolicy({
          groups: account.config.groups,
          target: groupId,
          senderPolicyMode,
          senderId,
          senderName,
          senderUsername,
          senderE164,
        });
      },
      resolveSystemPrompt: ({ cfg, accountId, chatType, groupId, groupChannel }) => {
        if (chatType !== "group" || !groupId) {
          return undefined;
        }
        const { groups } = mergeIrcAccountConfig(cfg, accountId ?? resolveDefaultIrcAccountId(cfg));
        const target =
          groupChannel?.toLowerCase() === groupId.toLowerCase() ? groupChannel : groupId;
        return resolveIrcGroupMatch({ groups, target }).groupConfig?.systemPrompt;
      },
    },
    messaging: {
      targetPrefixes: ["irc"],
      normalizeTarget: normalizeIrcMessagingTarget,
      inferTargetChatType: ({ to }) => {
        const target = normalizeIrcMessagingTarget(to);
        return target ? (isChannelTarget(target) ? "group" : "direct") : undefined;
      },
      resolveOutboundSessionRoute: resolveIrcOutboundSessionRoute,
      targetResolver: {
        looksLikeId: looksLikeIrcTargetId,
        hint: "<#channel|nick>",
      },
    },
    message: ircMessageAdapter,
    resolver: {
      resolveTargets: async ({ inputs, kind }) => {
        return inputs.map((input) => {
          const normalized = normalizeIrcMessagingTarget(input);
          if (!normalized) {
            return {
              input,
              resolved: false,
              note: "invalid IRC target",
            };
          }
          if (kind === "group") {
            const groupId = isChannelTarget(normalized) ? normalized : `#${normalized}`;
            return {
              input,
              resolved: true,
              id: groupId,
              name: groupId,
            };
          }
          if (isChannelTarget(normalized)) {
            return {
              input,
              resolved: false,
              note: "expected user target",
            };
          }
          return {
            input,
            resolved: true,
            id: normalized,
            name: normalized,
          };
        });
      },
    },
    directory: createChannelDirectoryAdapter({
      listPeers: async (params) => listIrcDirectoryPeersFromConfig(params),
      listGroups: async (params) => {
        const entries = await listIrcDirectoryGroupsFromConfig(params);
        return entries.map((entry) => Object.assign({}, entry, { name: entry.id }));
      },
    }),
    status: createComputedAccountStatusAdapter<ResolvedIrcAccount, IrcProbe>({
      defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
      buildChannelSummary: ({ account, snapshot }) => ({
        ...buildProbeChannelStatusSummary(snapshot),
        host: account.host,
        port: snapshot.port,
        tls: account.tls,
        nick: account.nick,
      }),
      probeAccount: async ({ cfg, account, timeoutMs }) =>
        probeIrc(cfg as CoreConfig, { accountId: account.accountId, timeoutMs }),
      resolveAccountSnapshot: ({ account }) => ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: account.configured,
        extra: ircAccountDetails(account),
      }),
    }),
    gateway: {
      startAccount: async (ctx) => {
        const account = ctx.account;
        const statusSink = createAccountStatusSink(ctx);
        if (!account.configured) {
          throw new Error(
            `IRC is not configured for account "${account.accountId}" (need host and nick in channels.irc).`,
          );
        }
        ctx.log?.info?.(
          `[${account.accountId}] starting IRC provider (${account.host}:${account.port}${account.tls ? " tls" : ""})`,
        );
        const { monitorIrcProvider } = await import("./channel-runtime.js");
        await runPassiveAccountLifecycle({
          abortSignal: ctx.abortSignal,
          start: async () =>
            await monitorIrcProvider({
              accountId: account.accountId,
              config: ctx.cfg,
              runtime: ctx.runtime,
              abortSignal: ctx.abortSignal,
              statusSink,
            }),
          stop: async (monitor) => {
            await monitor.stop();
          },
        });
      },
    },
  },
  pairing: {
    text: {
      idLabel: "ircUser",
      message: PAIRING_APPROVED_MESSAGE,
      normalizeAllowEntry: (entry) => normalizeIrcAllowEntry(entry),
      notify: async ({ cfg, id, message, accountId }) => {
        const target = normalizePairingTarget(id);
        if (!target) {
          throw new Error(`invalid IRC pairing id: ${id}`);
        }
        const { sendMessageIrc } = await import("./channel-runtime.js");
        await sendMessageIrc(target, message, {
          cfg: cfg as CoreConfig,
          accountId,
        });
      },
    },
  },
  security: {
    resolveDmPolicy: resolveIrcDmPolicy,
    collectWarnings: collectIrcSecurityWarnings,
  },
  outbound: {
    base: {
      ...ircOutboundBaseAdapter,
      sendFormattedText: sendFormattedIrcText,
    },
    attachedResults: {
      channel: "irc",
      sendText: ({ onDeliveryResult: _onDeliveryResult, ...ctx }) =>
        ircMessageAdapter.send.text(ctx),
      sendMedia: ({ onDeliveryResult: _onDeliveryResult, mediaUrl, ...ctx }) =>
        ircMessageAdapter.send.media({ ...ctx, mediaUrl: mediaUrl ?? "" }),
    },
  },
});

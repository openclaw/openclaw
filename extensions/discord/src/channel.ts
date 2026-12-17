import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import {
  buildLegacyDmAccountAllowlistAdapter,
  createAccountScopedAllowlistNameResolver,
  createNestedAllowlistOverrideResolver,
} from "openclaw/plugin-sdk/allowlist-config-edit";
import { createChatChannelPlugin, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { createChannelMessageAdapterFromOutbound } from "openclaw/plugin-sdk/channel-outbound";
import { createPairingPrefixStripper } from "openclaw/plugin-sdk/channel-pairing";
import {
  buildTokenChannelStatusSummary,
  PAIRING_APPROVED_MESSAGE,
  projectCredentialSnapshotFields,
  resolveConfiguredFromCredentialStatuses,
} from "openclaw/plugin-sdk/channel-status";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createChannelDirectoryAdapter,
  createRuntimeDirectoryLiveAdapter,
} from "openclaw/plugin-sdk/directory-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import {
  resolveDefaultGroupPolicy,
  resolveOpenProviderRuntimeGroupPolicy,
} from "openclaw/plugin-sdk/runtime-group-policy";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTargetsWithOptionalToken } from "openclaw/plugin-sdk/target-resolver-runtime";
import {
  listDiscordStartupAccountIds,
  resolveDiscordAccount,
  resolveDiscordAccountAllowFrom,
  type ResolvedDiscordAccount,
} from "./accounts.js";
import { resolveDiscordAdoptedReplyThread } from "./active-turn-thread-route.js";
import { getDiscordApprovalCapability } from "./approval-native.js";
import { resolveRequiredDiscordChannelPermissions } from "./audit-core.js";
import { discordMessageActions } from "./channel-actions.js";
import {
  resolveDiscordAttachedOutboundTarget,
  resolveDiscordCommandConversation,
  resolveDiscordInboundConversation,
} from "./channel.conversation.js";
import {
  loadDiscordAuditModule,
  loadDiscordDirectoryConfigModule,
  loadDiscordDirectoryLiveModule,
  loadDiscordProbeRuntime,
  loadDiscordProviderRuntime,
  loadDiscordResolveChannelsModule,
  loadDiscordResolveUsersModule,
  loadDiscordSendModule,
  loadDiscordTargetResolverModule,
  probeDiscordStatusAccount,
} from "./channel.loaders.js";
import { openDiscordCommandDeployHashStore } from "./command-deploy-store.js";
import { prepareDiscordConversationRouteOwnersAsync } from "./conversation-route-owner.js";
import { shouldSuppressLocalDiscordExecApprovalPrompt } from "./exec-approvals.js";
import {
  resolveDiscordGroupRequireMention,
  resolveDiscordGroupToolPolicy,
} from "./group-policy.js";
import { withDiscordRequestAuthority } from "./internal/request-authority.js";
import { withAbortTimeout } from "./monitor/timeouts.js";
import {
  looksLikeDiscordTargetId,
  matchesDiscordToolContextTarget,
  normalizeDiscordMessagingTarget,
} from "./normalize.js";
import { discordOutbound } from "./outbound-payload.js";
import { resolveDiscordOutboundSessionRoute } from "./outbound-session-route.js";
import type { DiscordProbe } from "./probe.js";
import { getDiscordRuntime } from "./runtime.js";
import { discordSecurityAdapter } from "./security.js";
import { normalizeExplicitDiscordSessionKey } from "./session-key-normalization.js";
import { discordSetupContract } from "./setup-adapter.js";
import { createDiscordPluginBase, discordConfigAdapter } from "./shared.js";
import { collectDiscordStatusIssues } from "./status-issues.js";
import {
  describeDiscordDirectSendFailure,
  normalizeDiscordSnowflake,
  parseDiscordTarget,
  resolveDiscordDirectTarget,
} from "./target-parsing.js";
import { discordConversationBindings } from "./thread-bindings-channel.js";

const DISCORD_ACCOUNT_STARTUP_STAGGER_MS = 10_000;
const discordMessageAdapter = createChannelMessageAdapterFromOutbound({
  id: "discord",
  outbound: discordOutbound,
  live: {
    capabilities: {
      draftPreview: true,
      previewFinalization: true,
      progressUpdates: true,
    },
    finalizer: {
      capabilities: {
        finalEdit: false,
        normalFallback: true,
        discardPending: true,
      },
    },
  },
});

async function sendDiscordHeartbeatTyping(params: {
  cfg: OpenClawConfig;
  to: string;
  accountId?: string | null;
  threadId?: string | number | null;
  signal?: AbortSignal;
  assertPlatformSendAuthorized?: () => void;
}) {
  const { resolveDiscordTargetChannelId, sendTypingDiscord } = await loadDiscordSendModule();
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertPlatformSendAuthorized?.();
  };
  const opts = {
    cfg: params.cfg,
    accountId: params.accountId ?? undefined,
    signal: params.signal,
  };
  assertCurrent();
  await withDiscordRequestAuthority(assertCurrent, async () => {
    const { channelId } = await resolveDiscordTargetChannelId(
      resolveDiscordAttachedOutboundTarget(params),
      opts,
    );
    await sendTypingDiscord(channelId, opts);
  });
}

const resolveDiscordAllowlistGroupOverrides = createNestedAllowlistOverrideResolver({
  resolveRecord: (account: ResolvedDiscordAccount) => account.config.guilds,
  outerLabel: (guildKey) => `guild ${guildKey}`,
  resolveOuterEntries: (guildCfg) => guildCfg?.users,
  resolveChildren: (guildCfg) => guildCfg?.channels,
  innerLabel: (guildKey, channelKey) => `guild ${guildKey} / channel ${channelKey}`,
  resolveInnerEntries: (channelCfg) => channelCfg?.users,
});

const resolveDiscordAllowlistNames = createAccountScopedAllowlistNameResolver({
  resolveAccount: resolveDiscordAccount,
  resolveToken: (account: ResolvedDiscordAccount) => account.token,
  resolveNames: async ({ token, entries }) =>
    (await loadDiscordResolveUsersModule()).resolveDiscordUserAllowlist({ token, entries }),
});

const discordPluginBase = createDiscordPluginBase({ setupContract: discordSetupContract });

export const discordPlugin: ChannelPlugin<ResolvedDiscordAccount, DiscordProbe, unknown, 2> =
  createChatChannelPlugin<ResolvedDiscordAccount, DiscordProbe, unknown, 2>({
    base: {
      ...discordPluginBase,
      identityLink: {
        prepare: async (cfg, accountId) =>
          (await import("./identity-link.js")).discordIdentityLink.prepare(cfg, accountId),
      },
      allowlist: {
        ...buildLegacyDmAccountAllowlistAdapter({
          channelId: "discord",
          resolveAccount: resolveDiscordAccount,
          normalize: ({ cfg, accountId, values }) =>
            discordConfigAdapter.formatAllowFrom!({ cfg, accountId, allowFrom: values }),
          resolveDmAllowFrom: (account, { cfg }) =>
            resolveDiscordAccountAllowFrom({ cfg, accountId: account.accountId }),
          resolveGroupPolicy: (account) => account.config.groupPolicy,
          resolveGroupOverrides: resolveDiscordAllowlistGroupOverrides,
        }),
        resolveNames: resolveDiscordAllowlistNames,
      },
      groups: {
        resolveRequireMention: resolveDiscordGroupRequireMention,
        resolveToolPolicy: resolveDiscordGroupToolPolicy,
      },
      mentions: {
        stripPatterns: () => ["<@!?\\d+>"],
      },
      agentPrompt: {
        questionInputMode: "buttons",
        messageToolHints: () => [
          "- Discord mentions: use supported mention syntax: users `<@USER_ID>`, channels `<#CHANNEL_ID>`, and roles `<@&ROLE_ID>`. Plain `@name` text only pings when a configured `mentionAliases` entry rewrites it; do not use the legacy `<@!USER_ID>` nickname form.",
          "- Discord components: set `components` when sending messages to include buttons, selects, or v2 containers.",
          "- Forms: add `components.modal` (title, fields). OpenClaw adds a trigger button and routes submissions as new messages.",
        ],
      },
      messaging: {
        directTargetStyle: discordPluginBase.messaging?.directTargetStyle,
        inferTargetChatType: discordPluginBase.messaging?.inferTargetChatType,
        prepareConversationRouteOwnersAsync: prepareDiscordConversationRouteOwnersAsync,
        targetPrefixes: ["discord"],
        targetIdComparison: "lowercase",
        normalizeTarget: normalizeDiscordMessagingTarget,
        resolveDirectTarget: resolveDiscordDirectTarget,
        describeDirectSendFailure: describeDiscordDirectSendFailure,
        resolveInboundConversation: resolveDiscordInboundConversation,
        normalizeExplicitSessionKey: ({ sessionKey, ctx }) =>
          normalizeExplicitDiscordSessionKey(sessionKey, ctx),
        resolveSessionTarget: ({ id }) => normalizeDiscordMessagingTarget(`channel:${id}`),
        buildCrossContextPresentation: ({ originLabel, message }) => {
          const trimmed = message.trim();
          return {
            tone: "neutral" as const,
            blocks: [
              ...(trimmed
                ? ([
                    { type: "text" as const, text: message },
                    { type: "divider" as const },
                  ] as const)
                : []),
              { type: "context" as const, text: `From ${originLabel}` },
            ],
          };
        },
        resolveOutboundSessionRoute: resolveDiscordOutboundSessionRoute,
        targetResolver: {
          looksLikeId: looksLikeDiscordTargetId,
          hint: "<channelId|user:ID|channel:ID>",
          resolveTarget: async ({ cfg, accountId, input, normalized, preferredKind }) => {
            const defaultKind =
              preferredKind === "user" || normalized.startsWith("user:")
                ? "user"
                : preferredKind === "channel" ||
                    preferredKind === "group" ||
                    normalized.startsWith("channel:")
                  ? "channel"
                  : undefined;
            const resolved = await (
              await loadDiscordTargetResolverModule()
            ).resolveDiscordTarget(input, { cfg, accountId }, defaultKind ? { defaultKind } : {});
            if (!resolved || !looksLikeDiscordTargetId(resolved.normalized)) {
              return null;
            }
            if (
              !looksLikeDiscordTargetId(input) &&
              defaultKind === "channel" &&
              resolved.kind === "user"
            ) {
              return null;
            }
            return {
              to: resolved.normalized,
              kind: resolved.kind === "user" ? "user" : "channel",
              display: resolved.raw,
              source: resolved.normalized === normalized ? "normalized" : "directory",
            };
          },
        },
      },
      approvalCapability: getDiscordApprovalCapability(),
      directory: createChannelDirectoryAdapter({
        listPeers: async (params) =>
          (await loadDiscordDirectoryConfigModule()).listDiscordDirectoryPeersFromConfig(params),
        listGroups: async (params) =>
          (await loadDiscordDirectoryConfigModule()).listDiscordDirectoryGroupsFromConfig(params),
        ...createRuntimeDirectoryLiveAdapter({
          getRuntime: loadDiscordDirectoryLiveModule,
          listPeersLive: (runtime) => runtime.listDiscordDirectoryPeersLive,
          listGroupsLive: (runtime) => runtime.listDiscordDirectoryGroupsLive,
        }),
      }),
      message: discordMessageAdapter,
      resolver: {
        resolveTargets: async ({ cfg, accountId, inputs, kind }) => {
          const account = resolveDiscordAccount({ cfg, accountId });
          if (kind === "group") {
            return resolveTargetsWithOptionalToken({
              token: account.token,
              inputs,
              missingTokenNote: "missing Discord token",
              resolveWithToken: async ({ token, inputs: inputsValue }) =>
                (await loadDiscordResolveChannelsModule()).resolveDiscordChannelAllowlist({
                  token,
                  entries: inputsValue,
                }),
              mapResolved: (entry) => ({
                input: entry.input,
                resolved: entry.resolved,
                id: entry.channelId ?? entry.guildId,
                name:
                  entry.channelName ??
                  entry.guildName ??
                  (entry.guildId && !entry.channelId ? entry.guildId : undefined),
                note: entry.note,
              }),
            });
          }
          return resolveTargetsWithOptionalToken({
            token: account.token,
            inputs,
            missingTokenNote: "missing Discord token",
            resolveWithToken: async ({ token, inputs: inputsLocal }) =>
              (await loadDiscordResolveUsersModule()).resolveDiscordUserAllowlist({
                token,
                entries: inputsLocal,
              }),
            mapResolved: (entry) => ({
              input: entry.input,
              resolved: entry.resolved,
              id: entry.id,
              name: entry.name,
              note: entry.note,
            }),
          });
        },
      },
      actions: discordMessageActions,
      bindings: {
        compileConfiguredBinding: ({ conversationId }) => {
          const normalized = conversationId.trim();
          return normalized ? { conversationId: normalized } : null;
        },
        matchInboundConversation: ({ compiledBinding, conversationId, parentConversationId }) => {
          const bindingConversationId = compiledBinding.conversationId;
          if (bindingConversationId === conversationId) {
            return { conversationId, matchPriority: 2 };
          }
          if (
            parentConversationId &&
            parentConversationId !== conversationId &&
            bindingConversationId === parentConversationId
          ) {
            return {
              conversationId: parentConversationId,
              matchPriority: 1,
            };
          }
          return null;
        },
        resolveCommandConversation: resolveDiscordCommandConversation,
      },
      conversationBindings: discordConversationBindings,
      heartbeat: {
        sendTyping: sendDiscordHeartbeatTyping,
        sendTypingGuarded: sendDiscordHeartbeatTyping,
      },
      status: createComputedAccountStatusAdapter<ResolvedDiscordAccount, DiscordProbe>({
        defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID, {
          connected: false,
          reconnectAttempts: 0,
          lastConnectedAt: null,
          lastDisconnect: null,
          lastEventAt: null,
        }),
        collectStatusIssues: collectDiscordStatusIssues,
        buildChannelSummary: ({ snapshot }) =>
          buildTokenChannelStatusSummary(snapshot, { includeMode: false }),
        probeAccount: async ({ account, timeoutMs }) =>
          await probeDiscordStatusAccount({ token: account.token, timeoutMs }),
        formatCapabilitiesProbe: ({ probe }) => {
          const discordProbe = probe;
          const lines = [];
          if (discordProbe?.bot?.username) {
            const botId = discordProbe.bot.id ? ` (${discordProbe.bot.id})` : "";
            lines.push({ text: `Bot: @${discordProbe.bot.username}${botId}` });
          }
          const intents = discordProbe?.application?.intents;
          if (intents) {
            const summary = [
              `messageContent=${intents.messageContent ?? "unknown"}`,
              `guildMembers=${intents.guildMembers ?? "unknown"}`,
              `presence=${intents.presence ?? "unknown"}`,
            ].join(" ");
            lines.push({ text: `Intents: ${summary}` });
          }
          return lines;
        },
        buildCapabilitiesDiagnostics: async ({ account, cfg, target, timeoutMs }) => {
          if (!target?.trim()) {
            return undefined;
          }
          const parsedTarget = parseDiscordTarget(target, { defaultKind: "channel" });
          const details: Record<string, unknown> = {
            target: {
              raw: target,
              normalized: parsedTarget?.normalized,
              kind: parsedTarget?.kind,
              channelId: parsedTarget?.kind === "channel" ? parsedTarget.id : undefined,
            },
          };
          const permissionError = (text: string) => ({
            details,
            lines: [{ text, tone: "error" as const }],
          });
          if (!parsedTarget || parsedTarget.kind !== "channel") {
            return permissionError(
              "Permissions: Target looks like a DM user; pass channel:<id> to audit channel permissions.",
            );
          }
          const token = account.token?.trim();
          if (!token) {
            return permissionError("Permissions: Discord bot token missing for permission audit.");
          }
          const statusCfg: OpenClawConfig = {
            channels: {
              discord: {
                accounts: {
                  [account.accountId]: {
                    ...account.config,
                    token,
                  },
                },
              },
            },
          };
          try {
            const sendModule = await loadDiscordSendModule();
            const perms = await withAbortTimeout({
              timeoutMs,
              createTimeoutError: () =>
                new Error(`Capabilities diagnostic timed out after ${timeoutMs}ms`),
              run: async (signal) =>
                await sendModule.fetchChannelPermissionsDiscord(parsedTarget.id, {
                  includeMessagePolicyContext: true,
                  cfg: statusCfg,
                  token,
                  accountId: account.accountId ?? undefined,
                  signal,
                  timeoutMs,
                }),
            });
            const requiredPermissions = resolveRequiredDiscordChannelPermissions(perms.channelType);
            const missingRequired = requiredPermissions.filter(
              (permission) => !perms.permissions.includes(permission),
            );
            details.permissions = {
              channelId: perms.channelId,
              guildId: perms.guildId,
              isDm: perms.isDm,
              channelType: perms.channelType,
              permissions: perms.permissions,
              missingRequired,
              raw: perms.raw,
            };
            const messagePolicy = perms.guildId
              ? (await import("./capabilities-policy.js")).buildDiscordMessagePolicyDiagnostics({
                  account,
                  cfg,
                  target: perms,
                })
              : undefined;
            if (messagePolicy) {
              details.messagePolicy = messagePolicy.details;
            }
            return {
              details,
              lines: [
                {
                  text: `Permissions (${perms.channelId}): ${perms.permissions.length ? perms.permissions.join(", ") : "none"}`,
                },
                missingRequired.length > 0
                  ? { text: `Missing required: ${missingRequired.join(", ")}`, tone: "warn" }
                  : { text: "Missing required: none", tone: "success" },
                ...(messagePolicy?.lines ?? []),
              ],
            };
          } catch (err) {
            const message = formatErrorMessage(err);
            details.permissions = { channelId: parsedTarget.id, error: message };
            return permissionError(`Permissions: ${message}`);
          }
        },
        auditAccount: async ({ account, timeoutMs, cfg }) => {
          const { auditDiscordChannelPermissions, collectDiscordAuditChannelIds } =
            await loadDiscordAuditModule();
          const { channelIds, unresolvedChannels } = collectDiscordAuditChannelIds({
            cfg,
            accountId: account.accountId,
          });
          if (!channelIds.length && unresolvedChannels === 0) {
            return undefined;
          }
          const botToken = account.token?.trim();
          if (!botToken) {
            return {
              ok: unresolvedChannels === 0,
              checkedChannels: 0,
              unresolvedChannels,
              channels: [],
              elapsedMs: 0,
            };
          }
          const audit = await auditDiscordChannelPermissions({
            cfg,
            token: botToken,
            accountId: account.accountId,
            channelIds,
            timeoutMs,
          });
          return { ...audit, unresolvedChannels };
        },
        resolveAccountSnapshot: ({ account, cfg, runtime, probe, audit }) => {
          const configured =
            resolveConfiguredFromCredentialStatuses(account) ?? Boolean(account.token?.trim());
          const app = runtime?.application ?? (probe as { application?: unknown })?.application;
          const bot = runtime?.bot ?? (probe as { bot?: unknown })?.bot;
          const { groupPolicy } = resolveOpenProviderRuntimeGroupPolicy({
            providerConfigPresent: cfg.channels?.discord !== undefined,
            groupPolicy: account.config.groupPolicy,
            defaultGroupPolicy: resolveDefaultGroupPolicy(cfg),
          });
          return {
            accountId: account.accountId,
            name: account.name,
            enabled: account.enabled,
            configured,
            extra: {
              ...projectCredentialSnapshotFields(account),
              connected: runtime?.connected ?? false,
              reconnectAttempts: runtime?.reconnectAttempts,
              lastConnectedAt: runtime?.lastConnectedAt ?? null,
              lastDisconnect: runtime?.lastDisconnect ?? null,
              lastEventAt: runtime?.lastEventAt ?? null,
              application: app ?? undefined,
              bot: bot ?? undefined,
              audit,
              groupPolicy,
              guildsConfigured: Object.keys(account.config.guilds ?? {}).length,
            },
          };
        },
      }),
      gateway: {
        apiVersion: 2,
        startAccount: async (ctx) => {
          const readConfig = createRuntimeConfigReader(ctx.cfg);
          const account = ctx.account;
          if (account.tokenStatus === "configured_unavailable") {
            throw new Error(
              `Discord bot token configured for account "${account.accountId}" is unavailable; resolve SecretRefs against the active runtime snapshot before using this account.`,
            );
          }
          const startupIndex = listDiscordStartupAccountIds(ctx.cfg).indexOf(account.accountId);
          const startupDelayMs = Math.max(0, startupIndex) * DISCORD_ACCOUNT_STARTUP_STAGGER_MS;
          if (startupDelayMs > 0) {
            ctx.log?.info(
              `[${account.accountId}] delaying provider startup ${Math.round(startupDelayMs / 1000)}s to reduce Discord startup rate limits`,
            );
            try {
              await sleepWithAbort(startupDelayMs, ctx.abortSignal);
            } catch {
              return;
            }
          }
          const token = account.token.trim();
          void (async () => {
            try {
              const probe = await (
                await loadDiscordProbeRuntime()
              ).probeDiscord(token, 2500, {
                includeApplication: true,
              });
              if (ctx.abortSignal.aborted) {
                return;
              }
              ctx.setStatus({
                accountId: account.accountId,
                bot: probe.bot,
                application: probe.application,
              });
              if (probe.ok) {
                const username = probe.bot?.username?.trim();
                if (username) {
                  ctx.log?.info?.(`[${account.accountId}] Discord bot check resolved @${username}`);
                }
              } else if (getDiscordRuntime().logging.shouldLogVerbose()) {
                ctx.log?.debug?.(
                  `[${account.accountId}] bot check degraded: ${probe.error ?? `status ${probe.status ?? "unknown"}`}`,
                );
              }

              const messageContent = probe.application?.intents?.messageContent;
              if (messageContent === "disabled") {
                ctx.log?.warn?.(
                  `[${account.accountId}] Discord Message Content Intent is disabled; bot may not respond to channel messages. Enable it in Discord Dev Portal (Bot → Privileged Gateway Intents) or require mentions.`,
                );
              } else if (messageContent === "limited") {
                ctx.log?.info?.(
                  `[${account.accountId}] Discord Message Content Intent is limited; bots under 100 servers can use it without verification.`,
                );
              }
            } catch (err) {
              if (!ctx.abortSignal.aborted) {
                ctx.setStatus({
                  accountId: account.accountId,
                  bot: undefined,
                  application: undefined,
                });
              }
              if (getDiscordRuntime().logging.shouldLogVerbose()) {
                ctx.log?.debug?.(`[${account.accountId}] bot check failed: ${String(err)}`);
              }
            }
          })();
          ctx.log?.info(`[${account.accountId}] starting provider`);
          let commandDeployHashStore;
          try {
            commandDeployHashStore = openDiscordCommandDeployHashStore(
              getDiscordRuntime().state.openKeyedStore,
            );
          } catch (error) {
            ctx.log?.warn?.(
              `[${account.accountId}] Discord command deploy cache unavailable; continuing without persistence: ${formatErrorMessage(error)}`,
            );
          }
          await (
            await loadDiscordProviderRuntime()
          ).monitorDiscordProvider({
            scheduler: ctx.scheduler,
            token,
            accountId: account.accountId,
            config: ctx.cfg,
            readConfig,
            runtime: ctx.runtime,
            channelRuntime: ctx.channelRuntime,
            abortSignal: ctx.abortSignal,
            mediaMaxMb: account.config.mediaMaxMb,
            historyLimit: account.config.historyLimit,
            setStatus: (patch) => ctx.setStatus({ accountId: account.accountId, ...patch }),
            commandDeployHashStore,
          });
        },
      },
    },
    pairing: {
      text: {
        idLabel: "discordUserId",
        message: PAIRING_APPROVED_MESSAGE,
        normalizeAllowEntry: createPairingPrefixStripper(/^(discord|user):/i),
        notify: async ({ cfg, id, message, accountId }) => {
          await (
            await loadDiscordSendModule()
          ).sendMessageDiscord(`user:${id}`, message, {
            cfg,
            ...(accountId ? { accountId } : {}),
          });
        },
      },
    },
    security: discordSecurityAdapter,
    threading: {
      threadAddressing: "address",
      discovery: { source: "native", scope: "guild" },
      operations: {
        create: "thread-create",
        list: "thread-list",
        reply: {
          action: "thread-reply",
          resolveTarget({ target, threadId }) {
            const normalized = normalizeDiscordMessagingTarget(target);
            if (
              !normalized?.startsWith("channel:") ||
              (threadId !== undefined && normalizeDiscordMessagingTarget(threadId) !== normalized)
            ) {
              throw new Error(
                "Use the Discord thread ID as the target. Omit --thread-id or supply the same ID.",
              );
            }
            return { target: normalized };
          },
        },
        archive: "thread-archive",
        reopen: "thread-reopen",
      },
      matchesToolContextTarget: matchesDiscordToolContextTarget,
      resolveCurrentChannelId: resolveDiscordAttachedOutboundTarget,
      isThreadAddressedByTarget: ({ to, threadId }) =>
        /^\d+$/.test(String(threadId)) &&
        to === resolveDiscordAttachedOutboundTarget({ to, threadId }),
      resolveAutoThreadId: ({ to, toolContext }) => {
        const threadId = normalizeOptionalString(toolContext?.currentThreadTs);
        if (!threadId) {
          return undefined;
        }
        return normalizeDiscordMessagingTarget(to) === `channel:${threadId}` ? threadId : undefined;
      },
      scopedAccountReplyToMode: {
        resolveAccount: (cfg, accountId) => resolveDiscordAccount({ cfg, accountId }),
        resolveReplyToMode: (account) => account.config.replyToMode,
        fallback: "off",
      },
      buildToolContext: ({ context, hasRepliedRef }) => {
        const currentMessagingTarget = normalizeOptionalString(context.To);
        const nativeChannelId = normalizeOptionalString(context.NativeChannelId);
        const currentChatType =
          context.ChatType === "direct" ||
          context.ChatType === "group" ||
          context.ChatType === "channel"
            ? context.ChatType
            : undefined;
        return {
          currentChannelId: nativeChannelId
            ? normalizeDiscordMessagingTarget(nativeChannelId)
            : currentMessagingTarget,
          currentChatType,
          currentMessagingTarget,
          currentMessageId: normalizeDiscordSnowflake(context.CurrentMessageId ?? "") ?? undefined,
          hasRepliedRef,
        };
      },
      resolveReplyTransport: ({
        accountId,
        currentMessageId,
        replyToId,
        replyToIsExplicit,
        sessionKey,
        threadId,
        to,
      }) => {
        if (
          replyToIsExplicit &&
          replyToId &&
          replyToId !== currentMessageId &&
          normalizeDiscordSnowflake(replyToId)
        ) {
          return null;
        }
        if (threadId == null && currentMessageId && sessionKey && to?.startsWith("channel:")) {
          const adopted = resolveDiscordAdoptedReplyThread({
            accountId: accountId ?? DEFAULT_ACCOUNT_ID,
            sessionKey,
            sourceChannelId: to.slice("channel:".length),
            sourceMessageId: currentMessageId,
          });
          if (adopted) {
            return { threadId: adopted, replyToId: null };
          }
        }
        return replyToId && !normalizeDiscordSnowflake(replyToId) ? { replyToId: null } : null;
      },
    },
    outbound: {
      ...discordOutbound,
      preferFinalAssistantVisibleText: true,
      shouldTreatDeliveredTextAsVisible: ({ kind, text }) =>
        kind === "block" && typeof text === "string" && text.trim().length > 0,
      shouldSuppressLocalPayloadPrompt: shouldSuppressLocalDiscordExecApprovalPrompt,
    },
  });

import {
  buildDmGroupAccountAllowlistAdapter,
  createFlatAllowlistOverrideResolver,
} from "openclaw/plugin-sdk/allowlist-config-edit";
import {
  buildChannelOutboundSessionRoute,
  createChatChannelPlugin,
  type ChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import { createPairingPrefixStripper } from "openclaw/plugin-sdk/channel-pairing";
import {
  buildChannelGroupsScopeTree,
  createRestrictSendersChannelSecurity,
  resolveScopeRequireMention,
} from "openclaw/plugin-sdk/channel-policy";
import {
  createChannelDirectoryAdapter,
  createResolvedDirectoryEntriesLister,
} from "openclaw/plugin-sdk/directory-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { resolveLineAccount } from "./accounts.js";
import { lineChannelPluginCommon } from "./channel-shared.js";
import { lineConfigAdapter } from "./config-adapter.js";
import { lineDoctor } from "./doctor.js";
import { lineGatewayAdapter } from "./gateway.js";
import {
  resolveExactLineGroupConfigKey,
  resolveLineGroupConfigEntry,
  resolveLineGroupLookupIds,
} from "./group-keys.js";
import {
  inferLineTargetChatType,
  normalizeLineMessagingTarget,
  restoreLineGroupIdCase,
} from "./messaging-target.js";
import { lineMessageAdapter, lineOutboundAdapter } from "./outbound.js";
import { lineMessageActions } from "./rich-messages.js";
import { lineSetupContract } from "./setup-core.js";
import { lineSetupWizard } from "./setup-surface.js";
import { lineStatusAdapter } from "./status.js";
import type { LineProbeResult, ResolvedLineAccount } from "./types.js";

const loadLineChannelRuntime = createLazyRuntimeModule(() => import("./channel.runtime.js"));

const lineSecurityAdapter = createRestrictSendersChannelSecurity<ResolvedLineAccount>({
  channelKey: "line",
  resolveDmPolicy: (account) => account.config.dmPolicy,
  resolveDmAllowFrom: (account) => account.config.allowFrom,
  resolveGroupPolicy: (account) => account.config.groupPolicy,
  surface: "LINE groups",
  openScope: "any member in groups",
  groupPolicyPath: "channels.line.groupPolicy",
  groupAllowFromPath: "channels.line.groupAllowFrom",
  mentionGated: false,
  findingTitle: "LINE security warning",
  policyPathSuffix: "dmPolicy",
  approveHint: "openclaw pairing approve line <code>",
  normalizeDmEntry: (raw) => raw.replace(/^line:(?:user:)?/i, ""),
});

function normalizeLineConversationId(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return null;
  }
  const prefixed = trimmed.match(/^line:(?:(?:user|group|room):)?(.+)$/i)?.[1];
  return (prefixed ?? trimmed).trim() || null;
}

function normalizeLineDirectoryId(entry: string, kind: "direct" | "group"): string | null {
  const id = normalizeLineMessagingTarget(entry);
  return id && inferLineTargetChatType(id) === kind ? id : null;
}

type LineChannelPlugin = ChannelPlugin<ResolvedLineAccount, LineProbeResult>;

export const linePlugin: LineChannelPlugin = createChatChannelPlugin({
  base: {
    id: "line",
    ...lineChannelPluginCommon,
    setupWizard: lineSetupWizard,
    groups: {
      resolveRequireMention: (params) => {
        const tree = buildChannelGroupsScopeTree(params.cfg, "line", params.accountId);
        const matchedKey = resolveExactLineGroupConfigKey({
          groups: tree.scopes,
          groupId: params.groupId,
        });
        return resolveScopeRequireMention({
          tree,
          path: matchedKey ? [matchedKey] : [],
        });
      },
      resolveSystemPrompt: ({ cfg, accountId, chatType, groupId }) => {
        if (chatType !== "group" || !groupId) {
          return undefined;
        }
        const { config } = resolveLineAccount({ cfg, accountId: accountId ?? undefined });
        return resolveLineGroupConfigEntry(config.groups, {
          groupId: restoreLineGroupIdCase(groupId),
        })?.systemPrompt;
      },
    },
    allowlist: buildDmGroupAccountAllowlistAdapter({
      channelId: "line",
      resolveAccount: ({ cfg, accountId }) =>
        resolveLineAccount({ cfg, accountId: accountId ?? undefined }),
      normalize: ({ cfg, accountId, values }) =>
        lineConfigAdapter.formatAllowFrom!({ cfg, accountId, allowFrom: values }),
      resolveDmAllowFrom: (account) => account.config.allowFrom,
      resolveGroupAllowFrom: (account) => account.config.groupAllowFrom,
      resolveDmPolicy: (account) => account.config.dmPolicy,
      resolveGroupPolicy: (account) => account.config.groupPolicy,
      resolveGroupOverrides: createFlatAllowlistOverrideResolver({
        resolveRecord: (account) => account.config.groups,
        label: (groupId) => groupId,
        resolveEntries: (groupCfg) => groupCfg?.allowFrom,
      }),
    }),
    messaging: {
      targetPrefixes: ["line"],
      normalizeTarget: normalizeLineMessagingTarget,
      inferTargetChatType: ({ to }) => inferLineTargetChatType(to),
      resolveOutboundSessionRoute: ({ cfg, agentId, accountId, target }) => {
        const peerId = normalizeLineMessagingTarget(target);
        const chatType = inferLineTargetChatType(target);
        if (!peerId || !chatType) {
          return null;
        }
        const isRoom = peerId.startsWith("R");
        return buildChannelOutboundSessionRoute({
          cfg,
          agentId,
          channel: "line",
          accountId,
          recipientSessionExact: true,
          peer: { kind: chatType, id: peerId },
          chatType,
          from:
            chatType === "direct"
              ? `line:${peerId}`
              : isRoom
                ? `line:room:${peerId}`
                : `line:group:${peerId}`,
          to: peerId,
        });
      },
      resolveInboundConversation: (params) => {
        const conversationId =
          normalizeLineConversationId(params.conversationId) ??
          normalizeLineConversationId(params.to);
        return conversationId ? { conversationId } : null;
      },
      targetResolver: {
        looksLikeId: (id) => {
          const trimmed = id?.trim();
          if (!trimmed) {
            return false;
          }
          return /^[UCR][a-f0-9]{32}$/i.test(trimmed) || /^line:/i.test(trimmed);
        },
        hint: "<userId|groupId|roomId>",
      },
    },
    directory: createChannelDirectoryAdapter({
      listPeers: createResolvedDirectoryEntriesLister({
        kind: "user",
        resolveAccount: (cfg, accountId) =>
          resolveLineAccount({ cfg, accountId: accountId ?? undefined }),
        resolveSources: ({ config }) => [
          config.allowFrom ?? [],
          config.groupAllowFrom ?? [],
          ...Object.values(config.groups ?? {}).map((group) => group?.allowFrom ?? []),
        ],
        normalizeId: (entry) => normalizeLineDirectoryId(entry, "direct"),
      }),
      listGroups: createResolvedDirectoryEntriesLister({
        kind: "group",
        resolveAccount: (cfg, accountId) =>
          resolveLineAccount({ cfg, accountId: accountId ?? undefined }),
        resolveSources: ({ config }) => [Object.keys(config.groups ?? {})],
        normalizeId: (entry) =>
          normalizeLineDirectoryId(resolveLineGroupLookupIds(entry)[0] ?? "", "group"),
      }),
    }),
    setupContract: lineSetupContract,
    status: lineStatusAdapter,
    doctor: lineDoctor,
    gateway: lineGatewayAdapter,
    heartbeat: {
      sendTyping: async ({ cfg, to, accountId }) => {
        const chatId = normalizeLineMessagingTarget(to);
        if (!chatId || inferLineTargetChatType(chatId) !== "direct") {
          return;
        }
        const { showLoadingAnimation } = await loadLineChannelRuntime();
        await showLoadingAnimation(chatId, { cfg, accountId: accountId ?? undefined });
      },
    },
    message: lineMessageAdapter,
    actions: lineMessageActions,
    bindings: {
      compileConfiguredBinding: ({ conversationId }) => {
        const normalized = normalizeLineConversationId(conversationId);
        return normalized ? { conversationId: normalized } : null;
      },
      matchInboundConversation: ({ compiledBinding, conversationId }) => {
        const normalizedIncoming = normalizeLineConversationId(conversationId);
        if (!normalizedIncoming || compiledBinding.conversationId !== normalizedIncoming) {
          return null;
        }
        return {
          conversationId: normalizedIncoming,
          matchPriority: 2,
        };
      },
      resolveCommandConversation: (params) => {
        const conversationId =
          normalizeLineConversationId(params.originatingTo) ??
          normalizeLineConversationId(params.commandTo) ??
          normalizeLineConversationId(params.fallbackTo);
        return conversationId ? { conversationId } : null;
      },
    },
    conversationBindings: {
      defaultTopLevelPlacement: "current",
    },
    agentPrompt: {
      messageToolCapabilities: () => ["inlineButtons"],
      messageToolHints: () => [
        "",
        "### LINE structured output",
        "Use `presentation.blocks` for buttons, yes/no choices, and selectable options; LINE maps them to Flex controls or quick replies.",
        "Use `channelData.line.location` for a location pin and `channelData.line.card` for one LINE-specific card. Supported card types are `media_player`, `event`, `agenda`, `device`, and `appletv_remote`.",
        "Send rich output with the structured message fields. Double-bracket marker text has no special meaning.",
      ],
    },
  },
  pairing: {
    text: {
      idLabel: "lineUserId",
      message: "OpenClaw: your access has been approved.",
      normalizeAllowEntry: createPairingPrefixStripper(/^line:(?:user:)?/i),
      notify: async ({ cfg, id, message, accountId }) => {
        const account = resolveLineAccount({
          cfg,
          accountId,
        });
        if (!account.channelAccessToken) {
          throw new Error("LINE channel access token not configured");
        }
        const { pushMessageLine } = await loadLineChannelRuntime();
        await pushMessageLine(id, message, {
          cfg,
          accountId: account.accountId,
          channelAccessToken: account.channelAccessToken,
        });
      },
    },
  },
  security: lineSecurityAdapter,
  threading: {
    scopedAccountReplyToMode: {
      resolveAccount: (cfg, accountId) =>
        resolveLineAccount({ cfg, accountId: accountId ?? undefined }),
      resolveReplyToMode: (account) => account.config.replyToMode,
      fallback: "off",
    },
  },
  outbound: lineOutboundAdapter,
});

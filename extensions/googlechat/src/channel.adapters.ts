import { adaptScopedAccountAccessor } from "openclaw/plugin-sdk/channel-config-helpers";
import type {
  ChannelThreadingContext,
  ChannelThreadingToolContext,
} from "openclaw/plugin-sdk/channel-contract";
import { missingTargetError } from "openclaw/plugin-sdk/channel-feedback";
import { identityEntryAuthenticationClassifier } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  defineChannelMessageAdapter,
  type ChannelMessageSendTextContext,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  createAllowlistProviderOpenWarningCollector,
  createConditionalWarningCollector,
} from "openclaw/plugin-sdk/channel-policy";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-status";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createChannelDirectoryAdapter,
  listResolvedDirectoryGroupEntriesFromMapKeys,
  listResolvedDirectoryUserEntriesFromAllowFrom,
} from "openclaw/plugin-sdk/directory-runtime";
import { createLazyRuntimeNamedExport } from "openclaw/plugin-sdk/lazy-runtime";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleChatAccount, type ResolvedGoogleChatAccount } from "./accounts.js";
import { shouldSuppressGoogleChatManualExecApprovalFollowupPayload } from "./approval-card-actions.js";
import { formatGoogleChatAllowFromEntry } from "./channel-base.js";
import {
  formatGoogleChatTextChunks,
  formatGoogleChatMediaText,
  GOOGLE_CHAT_FORMAT_PROFILE,
  sanitizeGoogleChatText,
} from "./format.js";
import { resolveGoogleChatGroupRequireMention } from "./group-policy.js";
import { googleChatIngressIdentity } from "./ingress-identity.js";
import { googleChatSendResult } from "./send-result.js";
import {
  isGoogleChatUserTarget,
  normalizeGoogleChatParentTarget,
  normalizeGoogleChatTarget,
  resolveGoogleChatOutboundSpace,
} from "./targets.js";
import {
  readGoogleChatThreadId,
  requireGoogleChatThread,
  resolveGoogleChatThread,
} from "./thread-target.js";

const loadGoogleChatChannelRuntime = createLazyRuntimeNamedExport(
  () => import("./channel.runtime.js"),
  "googleChatChannelRuntime",
);

const collectGoogleChatGroupPolicyWarnings =
  createAllowlistProviderOpenWarningCollector<ResolvedGoogleChatAccount>({
    providerConfigPresent: (cfg) => cfg.channels?.googlechat !== undefined,
    resolveGroupPolicy: (account) => account.config.groupPolicy,
    buildOpenWarning: {
      surface: "Google Chat spaces",
      openBehavior: "allows any space to trigger (mention-gated)",
      remediation:
        'Set channels.googlechat.groupPolicy="allowlist" and configure channels.googlechat.groups',
    },
  });
const collectGoogleChatOpenGroupFindings = createConditionalWarningCollector.findings({
  collectWarnings: collectGoogleChatGroupPolicyWarnings,
  checkId: "channels.googlechat.groups.open",
  severity: "warn",
  title: "Google Chat security warning",
});

const collectGoogleChatSecurityWarnings = (params: {
  cfg: OpenClawConfig;
  account: ResolvedGoogleChatAccount;
}) => [
  ...collectGoogleChatOpenGroupFindings(params),
  ...(params.account.config.dmPolicy === "open"
    ? [
        '- Google Chat DMs are open to anyone. Set channels.googlechat.dmPolicy="pairing" or "allowlist".',
      ]
    : []),
];

export const googlechatGroupsAdapter = {
  resolveRequireMention: resolveGoogleChatGroupRequireMention,
};

export const googlechatDirectoryAdapter = createChannelDirectoryAdapter({
  listPeers: async (params) =>
    listResolvedDirectoryUserEntriesFromAllowFrom<ResolvedGoogleChatAccount>({
      ...params,
      resolveAccount: adaptScopedAccountAccessor(resolveGoogleChatAccount),
      resolveAllowFrom: (account) => account.config.allowFrom,
      normalizeId: (entry) => normalizeGoogleChatTarget(entry) ?? entry,
    }),
  listGroups: async (params) =>
    listResolvedDirectoryGroupEntriesFromMapKeys<ResolvedGoogleChatAccount>({
      ...params,
      resolveAccount: adaptScopedAccountAccessor(resolveGoogleChatAccount),
      resolveGroups: (account) => account.config.groups,
    }),
});

export const googlechatSecurityAdapter = {
  dm: {
    channelKey: "googlechat",
    resolvePolicy: (account: ResolvedGoogleChatAccount) => account.config.dmPolicy,
    resolveAllowFrom: (account: ResolvedGoogleChatAccount) => account.config.allowFrom,
    allowFromPathSuffix: "",
    classifyEntryAuthentication: identityEntryAuthenticationClassifier(googleChatIngressIdentity),
    normalizeEntry: formatGoogleChatAllowFromEntry,
  },
  collectWarnings: collectGoogleChatSecurityWarnings,
};

export const googlechatThreadingAdapter = {
  threadAddressing: "address" as const,
  resolveCurrentChannelId: ({ to }: { to: string }) => normalizeGoogleChatParentTarget(to),
  deliveryThreadIds: {
    send(args: Readonly<Record<string, unknown>>) {
      const id = readGoogleChatThreadId(args.threadId ?? args.thread_id);
      if (!id) {
        return undefined;
      }
      return (to: string) => {
        const parent = normalizeGoogleChatParentTarget(to);
        return parent && isGoogleChatUserTarget(parent)
          ? id
          : requireGoogleChatThread(parent ?? "", id);
      };
    },
  },
  operations: {
    reply: {
      action: "send" as const,
      resolveTarget({
        target,
        threadId,
        replyTo,
      }: {
        target: string;
        threadId?: string;
        replyTo?: string;
      }) {
        const space = normalizeGoogleChatTarget(target);
        if (!space || !space.startsWith("spaces/")) {
          throw new Error("Target the named Google Chat space that owns the thread.");
        }
        if (threadId && replyTo && threadId !== replyTo) {
          throw new Error("Use the same Google Chat thread for --thread-id and --reply-to.");
        }
        return { target: space, threadId: requireGoogleChatThread(space, threadId ?? replyTo) };
      },
    },
  },
  scopedAccountReplyToMode: {
    resolveAccount: adaptScopedAccountAccessor(resolveGoogleChatAccount),
    resolveReplyToMode: (account: ResolvedGoogleChatAccount, _chatType?: string | null) =>
      account.config.replyToMode,
    fallback: "off" as const,
  },
  buildToolContext: ({
    cfg,
    accountId,
    context,
    hasRepliedRef,
  }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    context: ChannelThreadingContext;
    hasRepliedRef?: { value: boolean };
  }): ChannelThreadingToolContext => {
    const currentChannelId = normalizeGoogleChatTarget(context.To);
    const replyToId = currentChannelId
      ? resolveGoogleChatThread(
          currentChannelId,
          undefined,
          normalizeOptionalString(context.ReplyToIdFull) ??
            normalizeOptionalString(context.ReplyToId),
        )
      : undefined;

    return {
      currentChannelId,
      currentMessageId: replyToId,
      currentThreadTs: replyToId,
      replyToMode: resolveGoogleChatAccount({ cfg, accountId }).config.replyToMode,
      hasRepliedRef,
    };
  },
};

export const googlechatPairingTextAdapter = {
  idLabel: "googlechatUserId",
  message: PAIRING_APPROVED_MESSAGE,
  normalizeAllowEntry: formatGoogleChatAllowFromEntry,
  notify: async ({
    cfg,
    id,
    message,
    accountId,
  }: {
    cfg: OpenClawConfig;
    id: string;
    message: string;
    accountId?: string | null;
  }) => {
    const account = resolveGoogleChatAccount({ cfg, accountId });
    if (account.credentialSource === "none" || account.tokenStatus === "configured_unavailable") {
      return;
    }
    const user = normalizeGoogleChatTarget(id) ?? id;
    const target = isGoogleChatUserTarget(user) ? user : `users/${user}`;
    const space = await resolveGoogleChatOutboundSpace({ account, target });
    const { sendGoogleChatMessage } = await loadGoogleChatChannelRuntime();
    await sendGoogleChatMessage({
      account,
      space,
      text: message,
    });
  },
};

export const googlechatOutboundAdapter = {
  base: {
    deliveryMode: "direct" as const,
    chunker: formatGoogleChatTextChunks,
    chunkerMode: "markdown" as const,
    textChunkLimit: GOOGLE_CHAT_FORMAT_PROFILE.chunk.limit,
    sanitizeText: ({ text }: { text: string }) => sanitizeGoogleChatText(text),
    normalizePayload: ({ payload }: { payload: ReplyPayload }) => {
      if (shouldSuppressGoogleChatManualExecApprovalFollowupPayload(payload)) {
        return null;
      }
      const reply = resolveSendableOutboundReplyParts(payload);
      const { mediaUrl: _mediaUrl, mediaUrls: _mediaUrls, ...rest } = payload;
      return { ...rest, text: formatGoogleChatMediaText(reply.text, reply.mediaUrls) };
    },
    resolveTarget: ({ to }: { to?: string }) => {
      const normalized = normalizeGoogleChatTarget(to);
      return normalized
        ? { ok: true as const, to: normalized }
        : {
            ok: false as const,
            error: missingTargetError("Google Chat", "<spaces/{space}|users/{user}>"),
          };
    },
  },
  attachedResults: {
    channel: "googlechat" as const,
    sendText: async ({
      cfg,
      to,
      text,
      accountId,
      replyToId,
      threadId,
      assertDirectAdapterHandoff,
      onPlatformSendDispatch,
    }: Omit<ChannelMessageSendTextContext, "onDeliveryResult">) => {
      const account = resolveGoogleChatAccount({
        cfg,
        accountId,
      });
      if (!account.enabled) {
        throw new Error("Enable the selected Google Chat account before sending.");
      }
      const explicitThread = readGoogleChatThreadId(threadId);
      const space = await resolveGoogleChatOutboundSpace({
        account,
        target: to,
        assertDirectAdapterHandoff,
      });
      const thread = resolveGoogleChatThread(space, explicitThread, replyToId);
      const { sendGoogleChatMessage } = await loadGoogleChatChannelRuntime();
      const result = await sendGoogleChatMessage({
        account,
        space,
        text,
        thread,
        allowThreadFallback: explicitThread === undefined,
        assertDirectAdapterHandoff,
        onPlatformSendDispatch,
      });
      return googleChatSendResult(space, result);
    },
  },
};

export const googlechatMessageAdapter = defineChannelMessageAdapter({
  id: "googlechat",
  durableFinal: {
    capabilities: {
      text: true,
      media: true,
      thread: true,
      messageSendingHooks: true,
    },
  },
  send: {
    text: googlechatOutboundAdapter.attachedResults.sendText,
  },
});

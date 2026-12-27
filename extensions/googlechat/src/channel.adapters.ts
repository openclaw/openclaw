import { adaptScopedAccountAccessor } from "openclaw/plugin-sdk/channel-config-helpers";
import type {
  ChannelThreadingContext,
  ChannelThreadingToolContext,
} from "openclaw/plugin-sdk/channel-contract";
import { missingTargetError } from "openclaw/plugin-sdk/channel-feedback";
import {
  createAcceptedChannelDeliveryResult,
  createChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { identityEntryAuthenticationClassifier } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  createMessageReceiptFromOutboundResults,
  defineChannelMessageAdapter,
  type ChannelMessageSendMediaContext,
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
  splitGoogleChatMediaUrls,
} from "./format.js";
import { resolveGoogleChatGroupRequireMention } from "./group-policy.js";
import { googleChatIngressIdentity } from "./ingress-identity.js";
import {
  isGoogleChatUserTarget,
  normalizeGoogleChatTarget,
  resolveGoogleChatOutboundSpace,
} from "./targets.js";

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
    const replyToId =
      normalizeOptionalString(context.ReplyToIdFull) ?? normalizeOptionalString(context.ReplyToId);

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

async function sendGoogleChatOutbound({
  cfg,
  to,
  text,
  accountId,
  replyToId,
  threadId,
  assertDirectAdapterHandoff,
  onPlatformSendDispatch,
  mediaUrl,
  mediaAccess,
  mediaLocalRoots,
  mediaReadFile,
  onDeliveryResult,
}: Omit<ChannelMessageSendTextContext, "onDeliveryResult"> & {
  onDeliveryResult?: (result: {
    channel: "googlechat";
    messageId: string;
    receipt: ReturnType<typeof createMessageReceiptFromOutboundResults>;
  }) => void | Promise<void>;
} & Partial<
    Pick<
      ChannelMessageSendMediaContext,
      "mediaUrl" | "mediaAccess" | "mediaLocalRoots" | "mediaReadFile"
    >
  >) {
  const account = resolveGoogleChatAccount({
    cfg,
    accountId,
  });
  const space = await resolveGoogleChatOutboundSpace({
    account,
    target: to,
    assertDirectAdapterHandoff,
  });
  const thread =
    typeof threadId === "number"
      ? String(threadId)
      : mediaUrl && threadId === null
        ? undefined
        : (threadId ?? replyToId ?? undefined);
  const { sendGoogleChatMessage, uploadGoogleChatOutboundMedia } =
    await loadGoogleChatChannelRuntime();
  const { links, files } = splitGoogleChatMediaUrls(mediaUrl ? [mediaUrl] : []);
  const source = files[0];
  const attachment = source
    ? await uploadGoogleChatOutboundMedia({
        cfg,
        account,
        space,
        source,
        mediaAccess,
        mediaLocalRoots,
        mediaReadFile,
        assertDirectAdapterHandoff,
      })
    : undefined;
  const outboundText = links.length ? formatGoogleChatMediaText(text, links) : text;
  const textChunks =
    attachment &&
    Buffer.byteLength(outboundText ?? "", "utf8") > GOOGLE_CHAT_FORMAT_PROFILE.chunk.limit
      ? formatGoogleChatTextChunks(outboundText ?? "")
      : [outboundText];
  const chunks = textChunks.length ? textChunks : [undefined];
  let firstResult: { messageName?: string; threadName?: string } | null = null;
  let firstDeliveredThreadId: string | undefined;
  let continuationThread = thread;
  const accepted: Array<{ receipt: ReturnType<typeof createMessageReceiptFromOutboundResults> }> =
    [];
  try {
    for (const [index, chunk] of chunks.entries()) {
      const result = await sendGoogleChatMessage({
        account,
        space,
        text: chunk,
        ...(index === 0 && attachment ? { attachments: [attachment] } : {}),
        thread: continuationThread,
        assertDirectAdapterHandoff,
        onPlatformSendDispatch,
      });
      firstResult ??= result;
      if (result?.messageName?.trim()) {
        const receipt = {
          channel: "googlechat" as const,
          messageId: result.messageName.trim(),
          chatId: space,
          conversationId: space,
        };
        const partReceipt = createMessageReceiptFromOutboundResults({
          results: [{ ...receipt }],
          threadId: result.threadName ?? thread,
          kind: index === 0 && attachment ? "media" : "text",
        });
        accepted.push({ receipt: partReceipt });
        if (chunks.length > 1) {
          await onDeliveryResult?.({
            channel: "googlechat",
            messageId: receipt.messageId,
            receipt: partReceipt,
          });
        }
        firstDeliveredThreadId ??= result.threadName ?? thread;
        if (index === 0 && result.threadName) {
          continuationThread = result.threadName;
        }
      }
    }
  } catch (error) {
    if (accepted.length) {
      throw createChannelPartialDeliveryError(
        error,
        createAcceptedChannelDeliveryResult({
          results: accepted,
          kind: attachment ? "media" : "text",
        }),
      );
    }
    throw error;
  }
  const messageId = firstResult?.messageName ?? "";
  return {
    messageId,
    chatId: space,
    receipt: createMessageReceiptFromOutboundResults({
      results: accepted,
      threadId: firstDeliveredThreadId ?? thread,
      kind: attachment ? "media" : "text",
    }),
  };
}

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
      const { links, files } = splitGoogleChatMediaUrls(reply.mediaUrls);
      return {
        ...rest,
        text: formatGoogleChatMediaText(reply.text, links),
        ...(files.length ? { mediaUrls: files } : {}),
      };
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
    sendText: sendGoogleChatOutbound,
    sendMedia: sendGoogleChatOutbound,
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
    media: googlechatOutboundAdapter.attachedResults.sendMedia,
  },
});

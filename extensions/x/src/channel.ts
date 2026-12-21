import { readStringParam, readStringArrayParam } from "openclaw/plugin-sdk/channel-actions";
import { buildChannelConfigSchema, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { defineChannelMessageAdapter } from "openclaw/plugin-sdk/channel-outbound";
import { buildOpenGroupPolicyWarning } from "openclaw/plugin-sdk/channel-policy";
import { createStaticReplyToModeResolver } from "openclaw/plugin-sdk/conversation-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { extractToolSend } from "openclaw/plugin-sdk/tool-send";
import {
  listXAccountIds,
  resolveXAccount,
  resolveDefaultXAccountId,
  type ResolvedXAccount,
} from "./accounts.js";
import { normalizeXUserId } from "./allowlist.js";
import { XConfigSchema } from "./config-schema.js";
import { resolveXGuestToolPolicy, resolveXSenderTier } from "./guest-policy.js";
import { readXReplyOutcome, xReplyOutcomeGuidance } from "./outcome.js";
import { getXRuntime } from "./runtime.js";
import { channelSecrets } from "./secret-contract.js";
import type { sendXDelivery } from "./send.js";
import { normalizeXReplyTarget, resolveXConversationId, resolveXThreadReply } from "./target.js";

const send = async (params: Parameters<typeof sendXDelivery>[0]) =>
  (await import("./send.js")).sendXDelivery(params);
const sendRouted = async (params: Parameters<typeof sendXDelivery>[0]) =>
  send({ ...params, routedReply: params.routedReply ?? {} });
const senderGuidance =
  "X turns come from verified users and guests. Every turn starts with a host-generated sender line. Verified users may request work sessions; guests receive repository answers only.";
const message = defineChannelMessageAdapter({
  id: "x",
  send: { text: sendRouted, media: sendRouted },
});

export const xPlugin: ChannelPlugin<ResolvedXAccount> = {
  id: "x",
  meta: {
    id: "x",
    label: "X (Twitter)",
    selectionLabel: "X (Twitter mentions)",
    docsPath: "/channels/x",
    docsLabel: "x",
    blurb: "Allowlisted mentions with thread context and public replies.",
    order: 85,
  },
  capabilities: {
    chatTypes: ["group"],
    media: true,
    reactions: false,
    threads: true,
    polls: false,
    nativeCommands: false,
    blockStreaming: false,
  },
  reload: { configPrefixes: ["channels.x"] },
  configSchema: buildChannelConfigSchema(XConfigSchema),
  config: {
    listAccountIds: listXAccountIds,
    defaultAccountId: resolveDefaultXAccountId,
    resolveAccount: resolveXAccount,
    inspectAccount: (cfg, accountId) => {
      const account = resolveXAccount(cfg, accountId);
      return {
        accountId: account.accountId,
        enabled: account.enabled,
        configured: account.configured,
        name: account.name,
      };
    },
    isEnabled: (account) => account.enabled,
    isConfigured: (account) => account.configured,
    describeAccount: (account) => ({
      accountId: account.accountId,
      enabled: account.enabled,
      configured: account.configured,
      name: account.name,
      dmPolicy: "disabled",
    }),
    resolveAllowFrom: ({ cfg, accountId }) => resolveXAccount(cfg, accountId).config.allowFrom,
    formatAllowFrom: ({ allowFrom }) =>
      allowFrom.flatMap((entry) => normalizeXUserId(String(entry)) ?? []),
  },
  secrets: channelSecrets,
  agentPrompt: {
    messageToolHints: () => [
      senderGuidance,
      "X supports native proof attachments: up to four images or one MP4 video/GIF. Prefer inspected native media over sign-in links when useful; public work-session replies still require explicit approval.",
    ],
    inboundFormattingHints: () => ({
      text_markup: "plain_text",
      rules: [
        senderGuidance,
        "Replies are public plain text with optional native image/video attachments; documentation URLs may be cited.",
        xReplyOutcomeGuidance,
      ],
    }),
  },
  groups: {
    resolveRequireMention: () => true,
    resolveToolPolicy: ({ cfg, accountId, senderId }) => {
      const account = resolveXAccount(cfg, accountId);
      return resolveXSenderTier(account, senderId) === "maintainer"
        ? undefined
        : resolveXGuestToolPolicy(account);
    },
  },
  security: {
    collectWarnings: ({ account }) =>
      account.config.groupPolicy === "open" && !account.config.guests?.enabled
        ? [
            buildOpenGroupPolicyWarning({
              surface: "X public replies",
              openBehavior: "does not admit guests while guest mode is off",
              remediation:
                'Use channels.x.guests.enabled=true for repository-only guest answers, or set channels.x.groupPolicy="allowlist" for maintainers only.',
            }),
          ]
        : [],
  },
  messaging: {
    targetPrefixes: ["x"],
    normalizeTarget: normalizeXReplyTarget,
    inferTargetChatType: () => "group",
    targetResolver: {
      looksLikeId: (value) => Boolean(normalizeXReplyTarget(value)),
      hint: "x:<postId> or https://x.com/<handle>/status/<postId>",
    },
  },
  threading: {
    threadAddressing: "address",
    operations: { reply: { action: "send", resolveTarget: resolveXThreadReply } },
    // A conversation ID can constrain the reply, but only X can confirm the
    // post belongs to it. Keep the post itself as the recipient for binding.
    deliveryThreadIds: { send: ({ threadId }) => resolveXConversationId(threadId) },
    // The post selects the reply parent. The conversation scopes the receipt
    // and must not replace that parent when the agent sends implicitly.
    buildToolContext: ({ context, hasRepliedRef }) => ({
      currentChannelId: context.To?.trim() || undefined,
      currentThreadTs: context.MessageThreadId?.toString(),
      hasRepliedRef,
    }),
    resolveReplyToMode: createStaticReplyToModeResolver("all"),
  },
  actions: {
    describeMessageTool: ({ cfg, accountId }) =>
      (accountId
        ? [resolveXAccount(cfg, accountId)]
        : listXAccountIds(cfg).map((id) => resolveXAccount(cfg, id))
      ).some((account) => account.enabled && account.configured)
        ? { actions: ["send"], capabilities: [] }
        : null,
    supportsAction: ({ action }) => action === "send",
    extractToolSend: ({ args }) => extractToolSend(args, "sendMessage"),
    handleAction: async ({
      action,
      params,
      reply: resolvedReply,
      cfg,
      accountId,
      sessionKey,
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
      assertDirectAdapterHandoff,
    }) => {
      if (action !== "send") {
        throw new Error(`X does not support ${action}.`);
      }
      const reply = readXReplyOutcome(readStringParam(params, "message") ?? "");
      if (reply.outcome === "failure") {
        throw new Error("X does not post failure replies; report the failure in this session.");
      }
      const result = await send({
        cfg,
        accountId,
        to: readStringParam(params, "to", { required: true }),
        threadId: readStringParam(params, "threadId", {
          required:
            (Object.hasOwn(params, "threadId") ? params.threadId : params.thread_id) != null,
        }),
        replyToId:
          resolvedReply?.replyToId ??
          readStringParam(params, "replyTo", {
            required: (Object.hasOwn(params, "replyTo") ? params.replyTo : params.reply_to) != null,
          }),
        text: reply.text,
        mediaUrl: readStringParam(params, "media"),
        mediaUrls: readStringArrayParam(params, "mediaUrls"),
        mediaAccess,
        mediaLocalRoots,
        mediaReadFile,
        assertDirectAdapterHandoff,
        sessionKey,
      });
      const summary = {
        ok: true,
        messageId: result.messageId,
        threadId: result.receipt.threadId,
        replyToId: result.receipt.parts.at(-1)?.replyToId,
      };
      return textResult(JSON.stringify(summary), { ...summary, receipt: result.receipt });
    },
  },
  message,
  outbound: {
    deliveryMode: "direct",
    normalizePayload: ({ payload }) =>
      payload.isError || payload.isStatusNotice
        ? {
            ...payload,
            channelData: {
              ...payload.channelData,
              x: payload.channelData?.x ?? { preserveReplyMetadata: true },
            },
          }
        : payload,
    sendPayloadGroupsMedia: true,
    deliveryCapabilities: { durableFinal: { payload: true } },
    sendText: sendRouted,
    sendMedia: sendRouted,
    sendPayload: async (ctx) => {
      const result = await sendRouted({
        ...ctx,
        text: ctx.payload.text ?? "",
        mediaUrl: ctx.payload.mediaUrl,
        mediaUrls: ctx.payload.mediaUrls,
        routedReply: {
          isError: ctx.payload.isError,
          isStatusNotice: ctx.payload.isStatusNotice,
        },
      });
      await ctx.onDeliveryResult?.(result);
      return result;
    },
  },
  status: {
    defaultRuntime: { accountId: "default", running: false },
    buildChannelSummary: ({ snapshot }) => snapshot,
    buildAccountSnapshot: async ({ account, runtime, cfg }) => ({
      ...runtime,
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
      dmPolicy: "disabled",
      guests: await (await import("./guests.js")).getXGuestStatus(getXRuntime(), account, cfg),
      verifiedFromGitHub: await (
        await import("./verified-github.js")
      ).getXGitHubStatus(getXRuntime(), account),
    }),
  },
  gateway: { startAccount: async (ctx) => (await import("./monitor.js")).startXAccount(ctx) },
};

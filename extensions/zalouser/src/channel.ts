import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { createScopedDmSecurityResolver } from "openclaw/plugin-sdk/channel-config-helpers";
import type {
  ChannelDirectoryEntry,
  ChannelGroupContext,
} from "openclaw/plugin-sdk/channel-contract";
import { createChatChannelPlugin, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createAccountStatusSink,
  defineChannelMessageAdapter,
  type ChannelMessageSendResult,
  type ChannelMessageSendTextContext,
} from "openclaw/plugin-sdk/channel-outbound";
import { createPairingPrefixStripper } from "openclaw/plugin-sdk/channel-pairing";
import {
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
} from "openclaw/plugin-sdk/channel-policy";
import {
  createEmptyChannelResult,
  type ChannelOutboundAdapter,
  type OutboundDeliveryResult,
} from "openclaw/plugin-sdk/channel-send-result";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createStaticReplyToModeResolver } from "openclaw/plugin-sdk/conversation-runtime";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { formatErrorMessage, toStringifiedError } from "openclaw/plugin-sdk/error-runtime";
import { buildPassiveProbedChannelStatusSummary } from "openclaw/plugin-sdk/extension-shared";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  isNumericTargetId,
  sendPayloadWithChunkedTextAndMedia,
} from "openclaw/plugin-sdk/reply-payload";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  chunkTextForOutbound,
  sanitizeAssistantVisibleText,
} from "openclaw/plugin-sdk/text-chunking";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import {
  checkZcaAuthenticated,
  listZalouserAccountIds,
  resolveDefaultZalouserAccountId,
  resolveZalouserAccountSync,
  type ResolvedZalouserAccount,
} from "./accounts.js";
import { buildZalouserGroupCandidates, resolveZalouserGroupScope } from "./group-policy.js";
import { resolveZalouserReactionMessageIds } from "./message-sid.js";
import type { ZalouserProbeResult } from "./probe.js";
import { writeQrDataUrlToTempFile } from "./qr-temp-file.js";
import { getZalouserRuntime } from "./runtime.js";
import {
  normalizeZalouserTarget,
  parseZalouserOutboundTarget,
  resolveZalouserOutboundSessionRoute,
  parseZalouserDirectoryGroupId,
} from "./session-route.js";
import { resolveZalouserDmSessionScope } from "./session-scope.js";
import { createZalouserSetupWizardProxy, zalouserSetupContract } from "./setup-core.js";
import { createZalouserPluginBase } from "./shared.js";
import { collectZalouserStatusIssues } from "./status-issues.js";
import type { ZaloSendOptions, ZcaFriend } from "./types.js";

const ZALOUSER_TEXT_CHUNK_LIMIT = 2000;

type ZalouserSendMediaContext = ChannelMessageSendTextContext & {
  mediaUrl?: string;
  mediaAccess?: ZaloSendOptions["mediaAccess"];
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
};

function resolveZalouserQrProfile(accountId?: string | null): string {
  const normalized = normalizeAccountId(accountId);
  if (normalized === DEFAULT_ACCOUNT_ID) {
    return process.env.ZALOUSER_PROFILE?.trim() || process.env.ZCA_PROFILE?.trim() || "default";
  }
  return normalized;
}

function resolveZalouserGroupPolicyScope(params: ChannelGroupContext) {
  const account = resolveZalouserAccountSync({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  return resolveZalouserGroupScope(
    account.config.groups,
    buildZalouserGroupCandidates({
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      allowNameMatching: isDangerousNameMatchingEnabled(account.config),
    }),
  );
}

async function sendZalouserFromContext({
  to,
  text,
  mediaUrl,
  accountId,
  cfg,
  mediaAccess,
  mediaLocalRoots,
  mediaReadFile,
  signal,
  assertDirectAdapterHandoff,
  onPlatformSendDispatch,
  onDeliveryResult,
}: ZalouserSendMediaContext) {
  const { sendMessageZalouser } = await loadZalouserChannelRuntime();
  const account = resolveZalouserAccountSync({ cfg, accountId });
  const target = parseZalouserOutboundTarget(to);
  const result = await sendMessageZalouser(target.threadId, text, {
    cfg,
    profile: account.profile,
    signal,
    assertDirectAdapterHandoff,
    onPlatformSendDispatch,
    isGroup: target.isGroup,
    mediaUrl,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
    mediaMaxBytes: account.mediaMaxBytes,
    textMode: "markdown",
    textChunkMode: getZalouserRuntime().channel.text.resolveChunkMode(
      cfg,
      "zalouser",
      account.accountId,
    ),
    textChunkLimit: getZalouserRuntime().channel.text.resolveTextChunkLimit(
      cfg,
      "zalouser",
      account.accountId,
      {
        fallbackLimit: ZALOUSER_TEXT_CHUNK_LIMIT,
      },
    ),
    onDeliveryResult,
  });
  return result;
}

function toZalouserOutboundDeliveryResult(
  result: ChannelMessageSendResult,
): OutboundDeliveryResult {
  return createEmptyChannelResult("zalouser", {
    messageId:
      result.messageId ??
      result.receipt.primaryPlatformMessageId ??
      result.receipt.platformMessageIds[0],
    receipt: result.receipt,
  });
}

const sendZalouserOutbound: NonNullable<ChannelOutboundAdapter["sendMedia"]> = async ({
  onDeliveryResult,
  ...ctx
}) =>
  toZalouserOutboundDeliveryResult(
    await sendZalouserFromContext({
      ...ctx,
      onDeliveryResult: onDeliveryResult
        ? async (result) => {
            await onDeliveryResult(toZalouserOutboundDeliveryResult(result));
          }
        : undefined,
    }),
  );

const resolveZalouserDmPolicy = createScopedDmSecurityResolver<ResolvedZalouserAccount>({
  channelKey: "zalouser",
  resolvePolicy: (account) => account.config.dmPolicy,
  resolveAllowFrom: (account) => account.config.allowFrom,
  policyPathSuffix: "dmPolicy",
  normalizeEntry: (raw) => raw.trim().replace(/^(zalouser|zlu):/i, ""),
});

function mapZalouserDirectoryUser(user: ZcaFriend): ChannelDirectoryEntry {
  return {
    kind: "user",
    id: user.userId,
    name: user.displayName,
    avatarUrl: user.avatar,
    raw: user,
  };
}

const loadZalouserChannelRuntime = createLazyRuntimeModule(() => import("./channel.runtime.js"));
const zalouserSetupWizardProxy = createZalouserSetupWizardProxy(
  async () => (await import("./setup-surface.js")).zalouserSetupWizard,
);

export const zalouserPlugin: ChannelPlugin<ResolvedZalouserAccount, ZalouserProbeResult> =
  createChatChannelPlugin({
    base: {
      ...createZalouserPluginBase({
        setupWizard: zalouserSetupWizardProxy,
        setupContract: zalouserSetupContract,
      }),
      groups: {
        resolveRequireMention: (params: ChannelGroupContext) =>
          resolveScopeRequireMention(resolveZalouserGroupPolicyScope(params)),
        resolveToolPolicy: (params: ChannelGroupContext) =>
          resolveScopeToolsPolicy(resolveZalouserGroupPolicyScope(params)),
      },
      actions: {
        describeMessageTool: ({ cfg, accountId }) => {
          const accounts = accountId
            ? [resolveZalouserAccountSync({ cfg, accountId })].filter((account) => account.enabled)
            : listZalouserAccountIds(cfg)
                .map((resolvedAccountId) =>
                  resolveZalouserAccountSync({ cfg, accountId: resolvedAccountId }),
                )
                .filter((account) => account.enabled);
          if (accounts.length === 0) {
            return null;
          }
          return { actions: ["react"] };
        },
        supportsAction: ({ action }) => action === "react",
        handleAction: async ({ action, channel, params, cfg, accountId, toolContext }) => {
          if (action !== "react") {
            throw new Error(`Zalouser action ${action} not supported`);
          }
          const { sendZaloReaction } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({ cfg, accountId });
          const explicitTarget =
            (typeof params.threadId === "string" ? params.threadId.trim() : "") ||
            (typeof params.to === "string" ? params.to.trim() : "") ||
            (typeof params.chatId === "string" ? params.chatId.trim() : "");
          const currentTarget = toolContext?.currentChannelId?.trim() ?? "";
          const rawTarget = explicitTarget || currentTarget;
          if (!rawTarget) {
            throw new Error("Zalouser react requires threadId (or to/chatId).");
          }
          const target = parseZalouserOutboundTarget(rawTarget);
          const isGroup =
            typeof params.isGroup === "boolean"
              ? params.isGroup
              : target.isGroup ||
                (rawTarget === currentTarget &&
                  toolContext?.currentChannelProvider === channel &&
                  toolContext?.currentChatType === "group");
          const emoji = typeof params.emoji === "string" ? params.emoji.trim() : "";
          if (!emoji) {
            throw new Error("Zalouser react requires emoji.");
          }
          const ids = resolveZalouserReactionMessageIds({
            messageId: typeof params.messageId === "string" ? params.messageId : undefined,
            cliMsgId: typeof params.cliMsgId === "string" ? params.cliMsgId : undefined,
            currentMessageId: toolContext?.currentMessageId,
          });
          if (!ids) {
            throw new Error(
              "Zalouser could not identify the chosen message from one ID. Pass the full ID (msgId:cliMsgId) as messageId, or omit messageId to react to the current message.",
            );
          }
          try {
            await sendZaloReaction({
              cfg,
              profile: account.profile,
              threadId: target.threadId,
              isGroup,
              msgId: ids.msgId,
              cliMsgId: ids.cliMsgId,
              emoji,
              remove: params.remove === true,
            });
          } catch (error) {
            throw toStringifiedError(
              formatErrorMessage(error) || "Failed to react on Zalo message",
            );
          }
          return textResult(
            params.remove === true
              ? `Removed reaction ${emoji} from ${ids.msgId}`
              : `Reacted ${emoji} on ${ids.msgId}`,
            {
              messageId: ids.msgId,
              cliMsgId: ids.cliMsgId,
              threadId: target.threadId,
            },
          );
        },
      },
      messaging: {
        targetPrefixes: ["zalouser", "zlu"],
        normalizeTarget: normalizeZalouserTarget,
        inferTargetChatType: ({ to }: { to: string }) => {
          try {
            return parseZalouserOutboundTarget(to).isGroup
              ? ("group" as const)
              : ("direct" as const);
          } catch {
            return undefined;
          }
        },
        resolveOutboundSessionRoute: resolveZalouserOutboundSessionRoute,
        targetResolver: {
          looksLikeId: (raw: string) => {
            const normalized = normalizeZalouserTarget(raw);
            if (!normalized) {
              return false;
            }
            if (/^group:[^\s]+$/i.test(normalized) || /^user:[^\s]+$/i.test(normalized)) {
              return true;
            }
            return isNumericTargetId(normalized);
          },
          hint: "<user:id|group:id>",
        },
      },
      directory: {
        self: async ({ cfg, accountId }) => {
          const { getZaloUserInfo } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({ cfg, accountId });
          const parsed = await getZaloUserInfo(account.profile, { cfg });
          if (!parsed?.userId) {
            return null;
          }
          return mapZalouserDirectoryUser(parsed);
        },
        listPeers: async ({ cfg, accountId, query, limit }) => {
          const { listZaloFriendsMatching } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({ cfg, accountId });
          const friends = await listZaloFriendsMatching(account.profile, query, { cfg });
          const rows = friends.map(mapZalouserDirectoryUser);
          return limit != null && limit > 0 ? rows.slice(0, limit) : rows;
        },
        listGroups: async ({ cfg, accountId, query, limit }) => {
          const { listZaloGroupsMatching } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({ cfg, accountId });
          const groups = await listZaloGroupsMatching(account.profile, query, {
            cfg,
            includeDirectoryId: true,
          });
          const rows = groups.map((group) => ({
            kind: "group" as const,
            id: `group:${group.groupId}`,
            name: group.name,
            raw: group,
          }));
          return limit != null && limit > 0 ? rows.slice(0, limit) : rows;
        },
        listGroupMembers: async ({ cfg, accountId, groupId, limit }) => {
          const { listZaloGroupMembers } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({ cfg, accountId: accountId ?? undefined });
          const normalizedGroupId = parseZalouserDirectoryGroupId(groupId);
          const members = await listZaloGroupMembers(account.profile, normalizedGroupId, cfg);
          const rows = members.map(mapZalouserDirectoryUser);
          return limit != null && limit > 0 ? rows.slice(0, limit) : rows;
        },
      },
      resolver: {
        resolveTargets: async ({ cfg, accountId, inputs, kind, runtime }) => {
          const results = [];
          for (const input of inputs) {
            const trimmed = input.trim();
            if (!trimmed) {
              results.push({ input, resolved: false, note: "empty input" });
              continue;
            }
            if (/^\d+$/.test(trimmed)) {
              results.push({ input, resolved: true, id: trimmed });
              continue;
            }
            try {
              const runtimeModule = await loadZalouserChannelRuntime();
              const account = resolveZalouserAccountSync({
                cfg,
                accountId: accountId ?? resolveDefaultZalouserAccountId(cfg),
              });
              if (kind === "user") {
                const friends = await runtimeModule.listZaloFriendsMatching(
                  account.profile,
                  trimmed,
                  { cfg },
                );
                const best = friends[0];
                results.push({
                  input,
                  resolved: Boolean(best?.userId),
                  id: best?.userId,
                  name: best?.displayName,
                  note: friends.length > 1 ? "multiple matches; chose first" : undefined,
                });
              } else {
                const groups = await runtimeModule.listZaloGroupsMatching(
                  account.profile,
                  trimmed,
                  { cfg },
                );
                const best =
                  groups.find(
                    (group) =>
                      normalizeLowercaseStringOrEmpty(group.name) ===
                      normalizeLowercaseStringOrEmpty(trimmed),
                  ) ?? groups[0];
                results.push({
                  input,
                  resolved: Boolean(best?.groupId),
                  id: best?.groupId,
                  name: best?.name,
                  note: groups.length > 1 ? "multiple matches; chose first" : undefined,
                });
              }
            } catch (err) {
              runtime.error?.(`zalouser resolve failed: ${String(err)}`);
              results.push({ input, resolved: false, note: "lookup failed" });
            }
          }
          return results;
        },
      },
      auth: {
        login: async ({ cfg, accountId, runtime }) => {
          const { startZaloQrLogin, waitForZaloQrLogin } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({
            cfg,
            accountId: accountId ?? resolveDefaultZalouserAccountId(cfg),
          });

          runtime.log(
            `Generating QR login for Zalo Personal (account: ${account.accountId}, profile: ${account.profile})...`,
          );

          const started = await startZaloQrLogin({
            profile: account.profile,
            cfg,
            timeoutMs: resolveTimeoutMs("plugin.zalouser.qr-start", 35_000, cfg),
          });
          if (!started.qrDataUrl) {
            throw new Error(started.message || "Failed to start QR login");
          }

          const qrPath = await writeQrDataUrlToTempFile(started.qrDataUrl, account.profile);
          if (qrPath) {
            runtime.log(`Scan QR image: ${qrPath}`);
          } else {
            runtime.log("QR generated but could not be written to a temp file.");
          }

          const waited = await waitForZaloQrLogin({
            profile: account.profile,
            cfg,
            timeoutMs: resolveTimeoutMs("plugin.zalouser.qr-wait", 180_000, cfg),
          });
          if (!waited.connected) {
            throw new Error(waited.message || "Zalouser login failed");
          }

          runtime.log(waited.message);
        },
      },
      message: defineChannelMessageAdapter({
        id: "zalouser",
        durableFinal: {
          capabilities: {
            text: true,
            media: true,
            messageSendingHooks: true,
          },
        },
        send: {
          text: sendZalouserFromContext,
          media: sendZalouserFromContext,
        },
      }),
      status: createComputedAccountStatusAdapter<ResolvedZalouserAccount, ZalouserProbeResult>({
        defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
        collectStatusIssues: collectZalouserStatusIssues,
        buildChannelSummary: ({ snapshot }) => buildPassiveProbedChannelStatusSummary(snapshot),
        probeAccount: async ({ account, timeoutMs, cfg }) =>
          (await loadZalouserChannelRuntime()).probeZalouser(account.profile, timeoutMs, cfg),
        resolveAccountSnapshot: ({ account }) => ({
          accountId: account.accountId,
          name: account.name,
          enabled: account.enabled,
          configured: Boolean(account.profile),
          extra: {
            dmPolicy: account.config.dmPolicy ?? "pairing",
          },
        }),
      }),
      gateway: {
        startAccount: async (ctx) => {
          const { getZaloUserInfo } = await loadZalouserChannelRuntime();
          const account = ctx.account;
          let userLabel = "";
          try {
            const userInfo = await getZaloUserInfo(account.profile, { cfg: ctx.cfg });
            if (userInfo?.displayName) {
              userLabel = ` (${userInfo.displayName})`;
            }
            ctx.setStatus({
              accountId: account.accountId,
              profile: userInfo,
            });
          } catch {}
          const statusSink = createAccountStatusSink(ctx);
          ctx.log?.info(`[${account.accountId}] starting zalouser provider${userLabel}`);
          const { monitorZalouserProvider } = await import("./monitor.js");
          return monitorZalouserProvider({
            account,
            config: ctx.cfg,
            runtime: ctx.runtime,
            abortSignal: ctx.abortSignal,
            statusSink,
          });
        },
        loginWithQrStart: async (params) => {
          const { startZaloQrLogin } = await loadZalouserChannelRuntime();
          const profile = resolveZalouserQrProfile(params.accountId);
          return await startZaloQrLogin({
            profile,
            force: params.force,
            timeoutMs: params.timeoutMs,
            assertCredentialPersistenceCurrent: params.assertCredentialPersistenceCurrent,
          });
        },
        loginWithQrWait: async (params) => {
          const { waitForZaloQrLogin } = await loadZalouserChannelRuntime();
          const profile = resolveZalouserQrProfile(params.accountId);
          return await waitForZaloQrLogin({
            profile,
            timeoutMs: params.timeoutMs,
          });
        },
        logoutAccount: async (ctx) =>
          await (
            await loadZalouserChannelRuntime()
          ).logoutZaloProfile(ctx.account.profile || resolveZalouserQrProfile(ctx.accountId)),
      },
    },
    security: {
      resolveDmPolicy: resolveZalouserDmPolicy,
      dmRouting: {
        resolveDmScope: ({ cfg }: { cfg: OpenClawConfig }) => resolveZalouserDmSessionScope(cfg),
      },
      collectAuditFindings: async (params: {
        accountId?: string | null;
        account: ResolvedZalouserAccount;
        orderedAccountIds: string[];
        hasExplicitAccountPath: boolean;
      }) => (await loadZalouserChannelRuntime()).collectZalouserSecurityAuditFindings(params),
    },
    threading: {
      resolveReplyToMode: createStaticReplyToModeResolver("off"),
    },
    pairing: {
      text: {
        idLabel: "zalouserUserId",
        message: "Your pairing request has been approved.",
        normalizeAllowEntry: createPairingPrefixStripper(/^(zalouser|zlu):/i),
        notify: async ({ cfg, id, message, accountId }) => {
          const { sendMessageZalouser } = await loadZalouserChannelRuntime();
          const account = resolveZalouserAccountSync({ cfg, accountId });
          const authenticated = await checkZcaAuthenticated(account.profile, { cfg });
          if (!authenticated) {
            throw new Error("Zalouser not authenticated");
          }
          await sendMessageZalouser(id, message, {
            cfg,
            profile: account.profile,
          });
        },
      },
    },
    outbound: {
      deliveryMode: "direct" as const,
      chunker: chunkTextForOutbound,
      chunkerMode: "markdown" as const,
      sendPayload: async (ctx: { payload: object } & Parameters<typeof sendZalouserOutbound>[0]) =>
        await sendPayloadWithChunkedTextAndMedia({
          ctx,
          sendText: sendZalouserOutbound,
          sendMedia: sendZalouserOutbound,
          emptyResult: createEmptyChannelResult("zalouser"),
        }),
      sendText: sendZalouserOutbound,
      sendMedia: sendZalouserOutbound,
      sanitizeText: ({ text }) => sanitizeAssistantVisibleText(text),
    },
  });

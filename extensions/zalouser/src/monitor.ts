import { mergeAllowlist, summarizeMapping } from "openclaw/plugin-sdk/allow-from";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import {
  createAcceptedChannelDeliveryResult,
  createChannelInboundEnvelopeBuilderAsync,
  createChannelPartialDeliveryError,
  formatInboundMediaUnavailableText,
  implicitMentionKindWhen,
  isChannelPartialDeliveryError,
  logInboundDrop,
  resolveInboundMentionDecision,
  type InboundMediaFacts,
} from "openclaw/plugin-sdk/channel-inbound";
import type { ChannelIngressContextBinding } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import { resolveChannelGroupsConfigPath } from "openclaw/plugin-sdk/channel-policy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { type HistoryEntry, createChannelHistoryWindow } from "openclaw/plugin-sdk/reply-history";
import {
  deliverTextOrMediaReply,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  resolveDefaultGroupPolicy,
  resolveOpenProviderRuntimeGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "openclaw/plugin-sdk/runtime-group-policy";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { buildZaloNameIndex } from "./directory-index.js";
import {
  buildZalouserGroupCandidates,
  findZalouserGroupEntry,
  isZalouserGroupEntryAllowed,
} from "./group-policy.js";
import {
  createZalouserIngressMonitor,
  normalizeZalouserAllowEntry,
  zalouserIngressIdentity,
} from "./ingress.js";
import { formatZalouserMessageSidFull, resolveZalouserMessageSid } from "./message-sid.js";
import { getZalouserRuntime } from "./runtime.js";
import { sendMessageZalouser } from "./send.js";
import { formatZalouserTarget } from "./session-route.js";
import { resolveZalouserDmSessionScope } from "./session-scope.js";
import type { ResolvedZalouserAccount } from "./types.js";
import {
  listZaloFriends,
  listZaloGroups,
  resolveZaloOwnUserId,
  resolveZaloGroupContext,
  sendZaloDeliveredEvent,
  sendZaloSeenEvent,
  sendZaloTypingEvent,
  startZaloListener,
} from "./zalo-js.js";

type ZalouserMonitorOptions = {
  account: ResolvedZalouserAccount;
  config: OpenClawConfig;
  runtime: RuntimeEnv;
  abortSignal: AbortSignal;
  statusSink?: (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
  ingressQueue?: Parameters<typeof createZalouserIngressMonitor>[0]["queue"];
};

const ZALOUSER_TEXT_LIMIT = 2000;

type ZalouserCoreRuntime = ReturnType<typeof getZalouserRuntime>;
function logVerbose(core: ZalouserCoreRuntime, runtime: RuntimeEnv, message: string): void {
  if (core.logging.shouldLogVerbose()) {
    runtime.log(`[zalouser] ${message}`);
  }
}

export async function monitorZalouserProvider(options: ZalouserMonitorOptions) {
  const { config } = options;
  const readConfig = createRuntimeConfigReader(config);
  let { account } = options;
  const { abortSignal, statusSink, runtime } = options;
  // Name resolution below copies the map; retain its authored scope before that projection.
  const groupsConfigPath = resolveChannelGroupsConfigPath({
    cfg: config,
    channel: "zalouser",
    accountId: account.accountId,
    groups: account.config.groups,
  });

  const core = getZalouserRuntime();
  const historyLimit = resolvePromptHistoryLimit(
    account.config.historyLimit ?? config.messages?.groupChat?.historyLimit,
  );
  const groupHistories = new Map<string, HistoryEntry[]>();

  try {
    const profile = account.profile;
    const allowFromEntries = (account.config.allowFrom ?? [])
      .map((entry) => normalizeZalouserAllowEntry(String(entry)))
      .filter((entry) => entry && entry !== "*");
    const groupAllowFromEntries = (account.config.groupAllowFrom ?? [])
      .map((entry) => normalizeZalouserAllowEntry(String(entry)))
      .filter((entry) => entry && entry !== "*");
    const allowNameMatching = isDangerousNameMatchingEnabled(account.config);

    if (allowNameMatching && (allowFromEntries.length > 0 || groupAllowFromEntries.length > 0)) {
      const friends = await listZaloFriends(profile);
      const byName = buildZaloNameIndex(friends, (friend) => friend.displayName);
      account = { ...account, config: { ...account.config } };
      for (const [key, entries, label] of [
        ["allowFrom", allowFromEntries, "zalouser users"],
        ["groupAllowFrom", groupAllowFromEntries, "zalouser group users"],
      ] as const) {
        if (entries.length === 0) {
          continue;
        }
        const additions: string[] = [];
        const mapping: string[] = [];
        const unresolved: string[] = [];
        for (const entry of entries) {
          if (/^\d+$/.test(entry)) {
            additions.push(entry);
            continue;
          }
          const matches = byName.get(normalizeLowercaseStringOrEmpty(entry)) ?? [];
          const match = matches[0];
          const id = match?.userId;
          if (id) {
            additions.push(id);
            mapping.push(`${entry}->${id}`);
          } else {
            unresolved.push(entry);
          }
        }
        account.config[key] = mergeAllowlist({ existing: account.config[key], additions });
        summarizeMapping(label, mapping, unresolved, runtime);
      }
    }

    const groupsConfig = account.config.groups ?? {};
    const groupKeys = Object.keys(groupsConfig).filter((key) => key !== "*");
    if (allowNameMatching && groupKeys.length > 0) {
      const groups = await listZaloGroups(profile);
      const byName = buildZaloNameIndex(groups, (group) => group.name);
      const mapping: string[] = [];
      const unresolved: string[] = [];
      const nextGroups = { ...groupsConfig };
      for (const entry of groupKeys) {
        const cleaned = normalizeZalouserAllowEntry(entry);
        const id = /^\d+$/.test(cleaned)
          ? cleaned
          : byName.get(normalizeLowercaseStringOrEmpty(cleaned))?.[0]?.groupId;
        if (!id) {
          unresolved.push(entry);
          continue;
        }
        if (!nextGroups[id]) {
          nextGroups[id] = expectDefined(groupsConfig[entry], "enumerated Zalouser group config");
        }
        mapping.push(`${entry}→${id}`);
      }
      account = {
        ...account,
        config: {
          ...account.config,
          groups: nextGroups,
        },
      };
      summarizeMapping("zalouser groups", mapping, unresolved, runtime);
    }
  } catch (err) {
    runtime.log?.(`zalouser resolve failed; using config entries. ${String(err)}`);
  }

  const ownUserId = await resolveZaloOwnUserId(account.profile);
  const ingress = createZalouserIngressMonitor({
    accountId: account.accountId,
    ownUserId,
    runtime,
    ...(options.ingressQueue ? { queue: options.ingressQueue } : {}),
    dispatch: async (message, turnAdoptionLifecycle) => {
      const pairing = createChannelPairingController({
        core,
        channel: "zalouser",
        accountId: account.accountId,
      });

      const rawBody = message.content?.trim();
      if (!rawBody) {
        return;
      }
      const commandBody = message.commandContent?.trim() ?? rawBody;

      const isGroup = message.isGroup;
      const chatId = message.threadId;
      const senderId = message.senderId?.trim();
      if (!senderId) {
        logVerbose(core, runtime, `zalouser: drop message ${chatId} (missing senderId)`);
        return;
      }
      const senderName = message.senderName ?? "";
      const configuredGroupName = message.groupName?.trim() || "";
      const groupContext =
        isGroup && !configuredGroupName
          ? await resolveZaloGroupContext(account.profile, chatId).catch((err: unknown) => {
              logVerbose(
                core,
                runtime,
                `zalouser: group context lookup failed for ${chatId}: ${String(err)}`,
              );
              return null;
            })
          : null;
      const groupName = configuredGroupName || groupContext?.name?.trim() || "";
      const groupMembers = groupContext?.members?.slice(0, 20).join(", ") || undefined;

      if (message.eventMessage) {
        try {
          const ack = {
            profile: account.profile,
            isGroup,
            message: message.eventMessage,
          };
          await sendZaloDeliveredEvent(ack);
          await sendZaloSeenEvent(ack);
        } catch (err) {
          logVerbose(
            core,
            runtime,
            `zalouser: delivery/seen ack failed for ${chatId}: ${String(err)}`,
          );
        }
      }

      const defaultGroupPolicy = resolveDefaultGroupPolicy(config);
      const { groupPolicy, providerMissingFallbackApplied } = resolveOpenProviderRuntimeGroupPolicy(
        {
          providerConfigPresent: config.channels?.zalouser !== undefined,
          groupPolicy: account.config.groupPolicy,
          defaultGroupPolicy,
        },
      );
      warnMissingProviderGroupPolicyFallbackOnce({
        providerMissingFallbackApplied,
        providerKey: "zalouser",
        accountId: account.accountId,
        log: (entry) => logVerbose(core, runtime, entry),
      });

      const groups = account.config.groups ?? {};
      const routeAllowlistConfigured = Object.keys(groups).length > 0;
      const allowNameMatching = isDangerousNameMatchingEnabled(account.config);
      let requireMention = false;
      if (isGroup) {
        const groupEntry = findZalouserGroupEntry(
          groups,
          buildZalouserGroupCandidates({
            groupId: chatId,
            groupName,
            allowNameMatching,
          }),
        );
        requireMention =
          typeof groupEntry?.requireMention === "boolean" ? groupEntry.requireMention : true;
        const routeMatched = Boolean(groupEntry);
        const routeEnabled = isZalouserGroupEntryAllowed(groupEntry);
        if (groupPolicy === "disabled") {
          logVerbose(core, runtime, `zalouser: drop group ${chatId} (groupPolicy=disabled)`);
          return;
        }
        if (routeMatched && !routeEnabled) {
          logVerbose(core, runtime, `zalouser: drop group ${chatId} (group disabled)`);
          return;
        }
        if (groupPolicy === "allowlist") {
          if (!routeAllowlistConfigured) {
            logVerbose(
              core,
              runtime,
              `zalouser: drop group ${chatId} (groupPolicy=allowlist, no allowlist)`,
            );
            return;
          }
          if (!routeMatched) {
            logVerbose(core, runtime, `zalouser: drop group ${chatId} (not allowlisted)`);
            return;
          }
        }
      }

      const dmPolicy = account.config.dmPolicy ?? "pairing";
      const configAllowFrom = normalizeStringEntries(account.config.allowFrom);
      const configGroupAllowFrom = normalizeStringEntries(account.config.groupAllowFrom);
      const senderGroupPolicy =
        routeAllowlistConfigured && configGroupAllowFrom.length === 0
          ? groupPolicy
          : groupPolicy === "disabled"
            ? "disabled"
            : configGroupAllowFrom.length > 0
              ? "allowlist"
              : "open";
      const shouldComputeCommandAuth = core.channel.commands.shouldComputeCommandAuthorized(
        commandBody,
        config,
      );
      const resolveAccessDecision = async (contextBinding?: ChannelIngressContextBinding) =>
        await core.channel.inbound.ingress.resolveStable({
          channelId: "zalouser",
          accountId: account.accountId,
          identity: zalouserIngressIdentity,
          cfg: config,
          readStoreAllowFrom: async () => await pairing.readAllowFromStore(),
          subject: { stableId: senderId },
          conversation: {
            kind: isGroup ? "group" : "direct",
            id: isGroup ? chatId : senderId,
          },
          contextBinding,
          dmPolicy,
          groupPolicy: senderGroupPolicy,
          policy: { groupAllowFromFallbackToAllowFrom: false },
          allowFrom: configAllowFrom,
          groupAllowFrom: configGroupAllowFrom,
          command: shouldComputeCommandAuth
            ? {
                directGroupAllowFrom: "effective",
                commandGroupAllowFromFallbackToAllowFrom: true,
              }
            : undefined,
        });
      let accessDecision = await resolveAccessDecision();
      if (isGroup && accessDecision.senderAccess.decision !== "allow") {
        if (accessDecision.senderAccess.reasonCode === "group_policy_empty_allowlist") {
          logVerbose(core, runtime, "Blocked zalouser group message (no group allowlist)");
        } else if (accessDecision.senderAccess.reasonCode === "group_policy_not_allowlisted") {
          logVerbose(
            core,
            runtime,
            `Blocked zalouser sender ${senderId} (not in groupAllowFrom/allowFrom)`,
          );
        }
        return;
      }

      if (!isGroup && accessDecision.senderAccess.decision !== "allow") {
        if (accessDecision.senderAccess.decision === "pairing") {
          await pairing.issueChallenge({
            senderId,
            senderIdLine: `Your Zalo user id: ${senderId}`,
            meta: { name: senderName || undefined },
            onCreated: () => {
              logVerbose(core, runtime, `zalouser pairing request sender=${senderId}`);
            },
            sendPairingReply: async (text) => {
              await sendMessageZalouser(chatId, text, { profile: account.profile });
              statusSink?.({ lastOutboundAt: Date.now() });
            },
            onReplyError: (err) => {
              logVerbose(
                core,
                runtime,
                `zalouser pairing reply failed for ${senderId}: ${String(err)}`,
              );
            },
          });
          return;
        }
        if (accessDecision.senderAccess.reasonCode === "dm_policy_disabled") {
          logVerbose(core, runtime, `Blocked zalouser DM from ${senderId} (dmPolicy=disabled)`);
        } else {
          logVerbose(
            core,
            runtime,
            `Blocked unauthorized zalouser sender ${senderId} (dmPolicy=${dmPolicy})`,
          );
        }
        return;
      }

      let commandAuthorized = accessDecision.commandAccess.requested
        ? accessDecision.commandAccess.authorized
        : undefined;
      const hasControlCommand = core.channel.commands.isControlCommandMessage(commandBody, config);
      if (isGroup && hasControlCommand && commandAuthorized !== true) {
        logVerbose(
          core,
          runtime,
          `zalouser: drop control command from unauthorized sender ${senderId}`,
        );
        return;
      }

      const peer = isGroup
        ? { kind: "group" as const, id: chatId }
        : { kind: "direct" as const, id: senderId };

      const route = core.channel.routing.resolveAgentRoute({
        cfg: config,
        channel: "zalouser",
        accountId: account.accountId,
        dmScope: resolveZalouserDmSessionScope(config),
        // Doctor migrates retired group-shaped DM keys; runtime consumes only canonical direct keys.
        peer,
      });
      const messageSid = resolveZalouserMessageSid({
        msgId: message.msgId,
        cliMsgId: message.cliMsgId,
        fallback: `${message.timestampMs}`,
      });
      const routeContextBinding: ChannelIngressContextBinding = {
        agentId: route.agentId,
        sessionKey: route.sessionKey,
        messageId: messageSid,
        inboundEventKind: "user_request",
      };
      accessDecision = await resolveAccessDecision(routeContextBinding);
      if (!accessDecision.senderAccess.allowed) {
        logVerbose(
          core,
          runtime,
          `zalouser: authorization changed before dispatch for ${senderId}`,
        );
        return;
      }
      commandAuthorized = accessDecision.commandAccess.requested
        ? accessDecision.commandAccess.authorized
        : undefined;
      if (isGroup && hasControlCommand && commandAuthorized !== true) {
        logVerbose(
          core,
          runtime,
          `zalouser: drop control command from unauthorized sender ${senderId}`,
        );
        return;
      }
      const historyKey = isGroup ? route.sessionKey : undefined;
      const channelHistory = createChannelHistoryWindow({
        historyMap: groupHistories,
      });

      const mentionRegexes = core.channel.mentions.buildMentionRegexes(config, route.agentId);
      const explicitMention = {
        hasAnyMention: message.hasAnyMention === true,
        isExplicitlyMentioned: message.wasExplicitlyMentioned === true,
        canResolveExplicit: message.canResolveExplicitMention === true,
      };
      const wasMentioned = isGroup
        ? core.channel.mentions.matchesMentionWithExplicit({
            text: rawBody,
            mentionRegexes,
            explicit: explicitMention,
          })
        : true;
      const canDetectMention = mentionRegexes.length > 0 || explicitMention.canResolveExplicit;
      const mentionDecision = resolveInboundMentionDecision({
        facts: {
          canDetectMention,
          wasMentioned,
          hasAnyMention: explicitMention.hasAnyMention,
          implicitMentionKinds: implicitMentionKindWhen(
            "quoted_bot",
            message.implicitMention === true,
          ),
        },
        policy: {
          isGroup,
          requireMention,
          allowTextCommands: core.channel.commands.shouldHandleTextCommands({
            cfg: config,
            surface: "zalouser",
          }),
          hasControlCommand,
          commandAuthorized: commandAuthorized === true,
        },
      });
      if (
        isGroup &&
        requireMention &&
        !canDetectMention &&
        !mentionDecision.effectiveWasMentioned
      ) {
        runtime.error?.(
          `[${account.accountId}] zalouser mention required but detection unavailable ` +
            `(missing mention regexes and bot self id); dropping group ${chatId}`,
        );
        return;
      }
      if (isGroup && mentionDecision.shouldSkip) {
        channelHistory.record({
          historyKey: historyKey ?? "",
          limit: historyLimit,
          entry:
            historyKey && rawBody
              ? {
                  sender: senderName || senderId,
                  body: rawBody,
                  timestamp: message.timestampMs,
                  messageId: messageSid,
                }
              : null,
        });
        logInboundDrop({
          log: runtime.log,
          channel: "zalouser",
          reason: "no mention",
          target: chatId,
          onceKey: JSON.stringify([account.accountId, chatId]),
          hint: `Mention patterns can be derived from the agent identity name. Set ${groupsConfigPath}[${JSON.stringify(chatId)}].requireMention=false to process messages without a mention. Preserve existing groups entries; when adding the first groups map, include "*": {} to keep other chats admitted.`,
        });
        return;
      }

      const fromLabel = isGroup ? groupName || `group:${chatId}` : senderName || `user:${senderId}`;
      const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({ cfg: config, route });
      const body = buildEnvelope({
        channel: "Zalo Personal",
        from: fromLabel,
        timestamp: message.timestampMs,
        body: rawBody,
      });
      const combinedBody =
        isGroup && historyKey
          ? channelHistory.buildPendingContext({
              historyKey,
              limit: historyLimit,
              currentMessage: body,
              formatEntry: (entry) =>
                buildEnvelope({
                  channel: "Zalo Personal",
                  from: fromLabel,
                  timestamp: entry.timestamp,
                  previousTimestamp: null,
                  body: `${entry.sender}: ${entry.body}${
                    entry.messageId ? ` [id:${entry.messageId}]` : ""
                  }`,
                }),
            })
          : body;
      const inboundHistory =
        isGroup && historyKey && historyLimit > 0
          ? channelHistory.buildInboundHistory({
              historyKey,
              limit: historyLimit,
            })
          : undefined;

      const normalizedTo = formatZalouserTarget(isGroup ? "group" : "direct", chatId);
      const messageSidFull = formatZalouserMessageSidFull({
        msgId: message.msgId,
        cliMsgId: message.cliMsgId,
      });

      let bodyForAgent = rawBody;
      let media: InboundMediaFacts[] | undefined;
      const attachment = message.attachment;
      if (attachment) {
        const signal = turnAdoptionLifecycle
          ? AbortSignal.any([abortSignal, turnAdoptionLifecycle.abortSignal])
          : abortSignal;
        accessDecision = await resolveAccessDecision(routeContextBinding);
        signal.throwIfAborted();
        if (
          !accessDecision.senderAccess.allowed ||
          (isGroup && hasControlCommand && !accessDecision.commandAccess.authorized)
        ) {
          return;
        }
        let saved: Awaited<ReturnType<typeof core.channel.media.saveRemoteMedia>> | undefined;
        try {
          saved = await core.channel.media.saveRemoteMedia({
            url: attachment.url,
            maxBytes: resolveChannelMediaLimit({
              cfg: readConfig(),
              channel: "zalouser",
              accountId: account.accountId,
            }).maxBytes,
            requireHttps: true,
            // Attachment payloads may name only Zalo CDN hosts, including redirects.
            ssrfPolicy: {
              hostnameAllowlist: ["*.zdn.vn", "*.dlfl.vn", "*.flchat.vn", "*.dlmd.me"],
            },
            responseHeaderTimeoutMs: 30_000,
            readIdleTimeoutMs: 30_000,
            timeoutMs: 120_000,
            requestInit: { signal },
            assertCurrent: () => signal.throwIfAborted(),
            originalFilename: attachment.fileName,
            filePathHint: attachment.fileName,
          });
        } catch {
          signal.throwIfAborted();
          runtime.error?.(`[${account.accountId}] Failed to download Zalo ${attachment.kind}`);
          bodyForAgent = formatInboundMediaUnavailableText({
            body: rawBody,
            notice: `[zalouser ${attachment.kind} attachment unavailable]`,
          });
        }
        try {
          // Downloads can outlive pairing access or the owning ingress claim.
          accessDecision = await resolveAccessDecision(routeContextBinding);
          signal.throwIfAborted();
          commandAuthorized = accessDecision.commandAccess.requested
            ? accessDecision.commandAccess.authorized
            : undefined;
          if (
            !accessDecision.senderAccess.allowed ||
            (isGroup && hasControlCommand && commandAuthorized !== true)
          ) {
            return;
          }
          if (saved) {
            media = [
              {
                path: saved.path,
                url: saved.path,
                contentType: saved.contentType,
                fileName: attachment.fileName ?? saved.fileName,
                sizeBytes: saved.size,
                kind: attachment.kind,
              },
            ];
          }
        } finally {
          if (saved && !media) {
            await core.channel.media.deleteMediaBuffer(saved.id).catch(() => {
              runtime.error?.(`[${account.accountId}] Failed to discard rejected Zalo attachment`);
            });
          }
        }
      }

      const ctxPayload = core.channel.inbound.buildContext({
        channelIngress: accessDecision,
        channel: "zalouser",
        accountId: route.accountId,
        messageId: messageSid,
        messageIdFull: messageSidFull,
        timestamp: message.timestampMs,
        from: isGroup ? normalizedTo : formatZalouserTarget("direct", senderId),
        sender: {
          id: senderId,
          name: senderName || undefined,
        },
        conversation: {
          kind: isGroup ? "group" : "direct",
          id: chatId,
          label: fromLabel,
        },
        route: {
          agentId: route.agentId,
          dmScope: route.dmScope,
          accountId: route.accountId,
          routeSessionKey: route.sessionKey,
          dispatchSessionKey: route.sessionKey,
        },
        reply: {
          to: normalizedTo,
          originatingTo: normalizedTo,
        },
        channelContext: {
          chat: {
            commandSource: message.commandSource,
            commandInvocationText: message.commandInvocationText ?? rawBody,
          },
        },
        message: {
          body: combinedBody,
          bodyForAgent,
          rawBody,
          commandBody,
          inboundHistory,
        },
        media,
        extra: {
          BodyForCommands: commandBody,
          GroupSubject: isGroup ? groupName || undefined : undefined,
          GroupChannel: isGroup ? groupName || undefined : undefined,
          GroupMembers: isGroup ? groupMembers : undefined,
          WasMentioned: isGroup ? mentionDecision.effectiveWasMentioned : undefined,
          CommandAuthorized: commandAuthorized,
          ReplyToId: message.quotedGlobalMsgId || undefined,
          ReplyToBody: message.quotedBody || undefined,
          ReplyToIsQuote: message.quotedGlobalMsgId ? true : undefined,
        },
      });

      const replyPipeline = {
        typing: {
          start: async () => {
            await sendZaloTypingEvent(chatId, {
              profile: account.profile,
              isGroup,
            });
          },
          onStartError: (err: unknown) => {
            runtime.error?.(
              `[${account.accountId}] zalouser typing start failed for ${chatId}: ${String(err)}`,
            );
            logVerbose(core, runtime, `zalouser typing failed for ${chatId}: ${String(err)}`);
          },
        },
      };

      await core.channel.inbound.dispatch({
        channel: "zalouser",
        accountId: account.accountId,
        cfg: config,
        route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
        ctxPayload,
        delivery: {
          preparePayload: (payload) => {
            if (payload.text === undefined) {
              return payload;
            }
            return {
              ...payload,
              text: core.channel.text.convertMarkdownTables(
                payload.text,
                core.channel.text.resolveMarkdownTableMode({
                  cfg: config,
                  channel: "zalouser",
                  accountId: account.accountId,
                }),
              ),
            };
          },
          durable: () => ({
            to: normalizedTo,
          }),
          deliver: async (payload) => {
            const profile = account.profile;
            const limit = resolveChannelMediaLimit({
              cfg: readConfig(),
              channel: "zalouser",
              accountId: account.accountId,
              direction: "outbound",
            });
            const deliveryAccountId = account.accountId;
            let visibleReplySent = false;
            const reply = resolveSendableOutboundReplyParts(payload);
            const chunkMode = core.channel.text.resolveChunkMode(
              config,
              "zalouser",
              deliveryAccountId,
            );
            const textChunkLimit = core.channel.text.resolveTextChunkLimit(
              config,
              "zalouser",
              deliveryAccountId,
              {
                fallbackLimit: ZALOUSER_TEXT_LIMIT,
              },
            );
            const accepted: Awaited<ReturnType<typeof sendMessageZalouser>>[] = [];
            const sendReplyPart = async (text: string, mediaUrl?: string) => {
              await sendMessageZalouser(chatId, text, {
                profile,
                mediaMaxBytes: limit.source === "default" ? undefined : limit.maxBytes,
                ...(mediaUrl
                  ? { mediaUrl, mediaAccess: resolveOutboundMediaAccessForConfig(config) }
                  : {}),
                isGroup,
                textMode: "markdown",
                textChunkMode: chunkMode,
                textChunkLimit,
                onDeliveryResult: (result) => {
                  accepted.push(result);
                  visibleReplySent = true;
                },
              });
              visibleReplySent = true;
            };
            try {
              await deliverTextOrMediaReply({
                payload,
                text: reply.text,
                sendText: sendReplyPart,
                sendMedia: async ({ mediaUrl, caption }) => {
                  await sendReplyPart(caption ?? "", mediaUrl);
                },
              });
            } catch (error) {
              if (!visibleReplySent) {
                throw error;
              }
              throw createChannelPartialDeliveryError(
                error,
                createAcceptedChannelDeliveryResult({
                  results: accepted.map((result) => ({ receipt: result.receipt })),
                  kind: reply.hasMedia ? "media" : "text",
                }),
              );
            }
            return { visibleReplySent };
          },
          onDelivered: (_payload, _info, result) => {
            if (result?.visibleReplySent !== false) {
              statusSink?.({ lastOutboundAt: Date.now() });
            }
          },
          onError: (err, info) => {
            if (isChannelPartialDeliveryError(err)) {
              statusSink?.({ lastOutboundAt: Date.now() });
            }
            runtime.error(
              `[${account.accountId}] Zalouser ${info.kind} reply failed: ${String(err)}`,
            );
          },
        },
        replyPipeline,
        record: {
          onRecordError: (err) => {
            runtime.error?.(`zalouser: failed updating session meta: ${String(err)}`);
          },
        },
        replyOptions: turnAdoptionLifecycle ? { turnAdoptionLifecycle } : undefined,
      });
      if (isGroup && historyKey) {
        channelHistory.clear({
          historyKey,
          limit: historyLimit,
        });
      }
    },
  });

  let listenerStop: (() => void) | null = null;
  let stopped = false;
  let stopTask: Promise<void> | undefined;

  const stop = (): Promise<void> => {
    stopTask ??= (async () => {
      stopped = true;
      listenerStop?.();
      listenerStop = null;
      await ingress.stop();
    })();
    return stopTask;
  };

  const { promise: waitForExit, resolve: resolveRun, reject: rejectRun } = createDeferred<void>();

  const settleSuccess = () => {
    void stop().then(resolveRun, rejectRun);
  };

  const settleFailure = (error: unknown) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    void stop().then(
      () => rejectRun(failure),
      (stopError: unknown) =>
        rejectRun(stopError instanceof Error ? stopError : new Error(String(stopError))),
    );
  };

  abortSignal.addEventListener("abort", settleSuccess, { once: true });

  let listener: Awaited<ReturnType<typeof startZaloListener>>;
  try {
    listener = await startZaloListener({
      accountId: account.accountId,
      profile: account.profile,
      abortSignal,
      onMessage: async (msg) => {
        if (stopped) {
          return;
        }
        statusSink?.({ lastInboundAt: Date.now() });
        await ingress.receive(msg);
      },
      onError: (err) => {
        if (stopped || abortSignal.aborted) {
          return;
        }
        runtime.error(`[${account.accountId}] Zalo listener error: ${String(err)}`);
        settleFailure(err);
      },
    });
  } catch (error) {
    abortSignal.removeEventListener("abort", settleSuccess);
    await ingress.stop();
    throw error;
  }

  listenerStop = listener.stop;
  if (stopped) {
    listenerStop();
    listenerStop = null;
  } else if (!abortSignal.aborted) {
    statusSink?.(channelReadyPatch());
  }

  if (abortSignal.aborted) {
    settleSuccess();
  }

  try {
    await waitForExit;
  } finally {
    abortSignal.removeEventListener("abort", settleSuccess);
  }

  return { stop };
}

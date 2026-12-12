import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import {
  adaptScopedAccountAccessor,
  createScopedDmSecurityResolver,
} from "openclaw/plugin-sdk/channel-config-helpers";
import type {
  ChannelDoctorAdapter,
  ChannelGroupContext,
  ChannelThreadingToolContext,
} from "openclaw/plugin-sdk/channel-contract";
import { createChatChannelPlugin, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createChannelMessageAdapterFromOutbound,
  createRuntimeOutboundDelegates,
} from "openclaw/plugin-sdk/channel-outbound";
import { createPairingPrefixStripper } from "openclaw/plugin-sdk/channel-pairing";
import {
  createAllowlistProviderOpenWarningCollector,
  createConditionalWarningCollector,
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
} from "openclaw/plugin-sdk/channel-policy";
import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-send-result";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-status";
import { createScopedAccountReplyToModeResolver } from "openclaw/plugin-sdk/conversation-runtime";
import {
  createChannelDirectoryAdapter,
  createResolvedDirectoryEntriesLister,
  createRuntimeDirectoryLiveAdapter,
} from "openclaw/plugin-sdk/directory-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  createLazyRuntimeNamedExport,
  createLazyRuntimeModule,
} from "openclaw/plugin-sdk/lazy-runtime";
import { chunkMarkdownTextWithMode } from "openclaw/plugin-sdk/reply-chunking";
import {
  buildProbeChannelStatusSummary,
  collectStatusIssuesFromLastError,
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import { matrixMessageActions } from "./actions.js";
import { matrixApprovalCapability } from "./approval-native.js";
import { resolveMatrixRoomToolPolicyProjection } from "./channel-policy-state.js";
import { matrixPluginBase } from "./channel.setup.js";
import {
  legacyConfigRules as MATRIX_LEGACY_CONFIG_RULES,
  normalizeCompatibilityConfig as normalizeMatrixCompatibilityConfig,
} from "./doctor-contract.js";
import { shouldSuppressLocalMatrixExecApprovalPrompt } from "./exec-approvals.js";
import {
  resolveDefaultMatrixAccountId,
  resolveMatrixAccountConfig,
  type ResolvedMatrixAccount,
} from "./matrix/accounts.js";
import { prepareMatrixConversationRouteOwnersAsync } from "./matrix/conversation-route-owner.js";
import { normalizeMatrixUserId, resolveMatrixDirectTarget } from "./matrix/monitor/allowlist.js";
import { buildMatrixRoomScopeTree, resolveMatrixRoomScopePath } from "./matrix/monitor/rooms.js";
import type { MatrixProbe } from "./matrix/probe.js";
import {
  isMatrixQualifiedUserId,
  isMatrixRoomId,
  normalizeMatrixMessagingTarget,
  normalizeMatrixResolvableTarget,
  resolveMatrixDirectUserId,
  resolveMatrixTargetIdentity,
} from "./matrix/target-ids.js";
import {
  setMatrixThreadBindingIdleTimeoutBySessionKey,
  setMatrixThreadBindingIdleTimeoutBySessionKeyAsync,
  setMatrixThreadBindingMaxAgeBySessionKey,
  setMatrixThreadBindingMaxAgeBySessionKeyAsync,
} from "./matrix/thread-bindings-shared.js";
import { matrixPresentationCapabilities } from "./presentation-capabilities.js";
import { collectRuntimeConfigAssignments, secretTargetRegistryEntries } from "./secret-contract.js";
import { resolveMatrixOutboundSessionRoute } from "./session-route.js";
import {
  defaultTopLevelPlacement,
  resolveMatrixInboundConversation,
} from "./thread-binding-api.js";
import type { CoreConfig, MatrixConfig } from "./types.js";

const loadMatrixChannelRuntime = createLazyRuntimeNamedExport(
  () => import("./channel.runtime.js"),
  "matrixChannelRuntime",
);

// Share the import across account starts; the monitor pulls in the reply pipeline.
const loadMatrixMonitorModule = createLazyRuntimeModule(() =>
  import("./matrix/monitor/index.js").catch((error: unknown) => {
    loadMatrixMonitorModule.clear();
    throw error;
  }),
);

const loadMatrixRoomId = createLazyRuntimeNamedExport(
  () => import("./matrix/send/targets.js"),
  "resolveMatrixRoomId",
);
const loadMatrixClient = createLazyRuntimeNamedExport(
  () => import("./matrix/send/client.js"),
  "withResolvedMatrixSendClient",
);

const loadMatrixResolver = createLazyRuntimeNamedExport(
  () => import("./resolve-targets.js"),
  "resolveMatrixTargets",
);

const matrixDoctor: ChannelDoctorAdapter = {
  dmAllowFromMode: "nestedOnly",
  groupModel: "sender",
  groupAllowFromFallbackToAllowFrom: false,
  warnOnEmptyGroupSenderAllowlist: true,
  legacyConfigRules: MATRIX_LEGACY_CONFIG_RULES,
  normalizeCompatibilityConfig: normalizeMatrixCompatibilityConfig,
};

function resolveMatrixGroupScope(params: ChannelGroupContext, useMonitorToolPolicy = false) {
  const matrixConfig = resolveMatrixAccountConfig({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  const rooms = useMonitorToolPolicy
    ? resolveMatrixRoomToolPolicyProjection({
        cfg: params.cfg,
        accountId: params.accountId,
        config: matrixConfig,
      })
    : (matrixConfig.groups ?? matrixConfig.rooms);
  const tree = buildMatrixRoomScopeTree(rooms);
  const roomId = normalizeMatrixResolvableTarget(params.groupId ?? "");
  const groupChannel = normalizeMatrixResolvableTarget(params.groupChannel ?? "");
  // Core may fall back to the display name; only recover the same room ID's casing.
  const aliases =
    roomId && groupChannel.toLowerCase() === roomId.toLowerCase() ? [groupChannel] : [];
  return {
    tree,
    path: resolveMatrixRoomScopePath({ tree, roomId, aliases }),
  };
}

function resolveMatrixDirectoryAccount(cfg: CoreConfig, accountId?: string | null) {
  return resolveMatrixAccountConfig({
    cfg,
    accountId: accountId ?? resolveDefaultMatrixAccountId(cfg),
  });
}

function normalizeMatrixDirectoryId(entry: string, kind: "user" | "group") {
  const raw = entry.replace(/^matrix:/i, "").trim();
  if (!raw || raw === "*") {
    return null;
  }
  const lowered = normalizeLowercaseStringOrEmpty(raw);
  if (kind === "user") {
    const cleaned = lowered.startsWith("user:") ? raw.slice("user:".length).trim() : raw;
    return cleaned.startsWith("@") ? `user:${cleaned}` : cleaned;
  }
  if (lowered.startsWith("room:") || lowered.startsWith("channel:")) {
    return raw;
  }
  return raw.startsWith("!") ? `room:${raw}` : raw;
}

const listMatrixDirectoryPeersFromConfig = createResolvedDirectoryEntriesLister<MatrixConfig>({
  kind: "user",
  resolveAccount: resolveMatrixDirectoryAccount,
  resolveSources: (account) => [
    account.dm?.allowFrom ?? [],
    account.groupAllowFrom ?? [],
    ...Object.values(account.groups ?? account.rooms ?? {}).map((room) => room.users ?? []),
  ],
  normalizeId: (entry) => normalizeMatrixDirectoryId(entry, "user"),
});

const listMatrixDirectoryGroupsFromConfig = createResolvedDirectoryEntriesLister<MatrixConfig>({
  kind: "group",
  resolveAccount: resolveMatrixDirectoryAccount,
  resolveSources: (account) => [Object.keys(account.groups ?? account.rooms ?? {})],
  normalizeId: (entry) => normalizeMatrixDirectoryId(entry, "group"),
});

async function sendMatrixHeartbeatTyping(
  to: string,
  isTyping: boolean,
  cfg: CoreConfig,
  accountId?: string | null,
): Promise<void> {
  await (
    await loadMatrixChannelRuntime()
  ).sendTypingMatrix(to, isTyping, {
    cfg,
    ...(accountId ? { accountId } : {}),
  });
}

function projectMatrixConversationBinding(binding: {
  boundAt: number;
  metadata?: {
    lastActivityAt?: number;
    idleTimeoutMs?: number;
    maxAgeMs?: number;
  };
}) {
  return {
    boundAt: binding.boundAt,
    lastActivityAt:
      typeof binding.metadata?.lastActivityAt === "number"
        ? binding.metadata.lastActivityAt
        : binding.boundAt,
    idleTimeoutMs:
      typeof binding.metadata?.idleTimeoutMs === "number"
        ? binding.metadata.idleTimeoutMs
        : undefined,
    maxAgeMs:
      typeof binding.metadata?.maxAgeMs === "number" ? binding.metadata.maxAgeMs : undefined,
  };
}

const resolveMatrixDmPolicy = createScopedDmSecurityResolver<ResolvedMatrixAccount>({
  channelKey: "matrix",
  resolvePolicy: (account) => account.config.dm?.policy,
  resolveAllowFrom: (account) => account.config.dm?.allowFrom,
  allowFromPathSuffix: "dm.",
  normalizeEntry: (raw) => normalizeMatrixUserId(raw),
});

const collectMatrixGroupPolicyWarnings =
  createAllowlistProviderOpenWarningCollector<ResolvedMatrixAccount>({
    providerConfigPresent: (cfg) => (cfg as CoreConfig).channels?.matrix !== undefined,
    resolveGroupPolicy: (account) => account.config.groupPolicy,
    buildOpenWarning: {
      surface: "Matrix rooms",
      openBehavior: "allows any room to trigger (mention-gated)",
      remediation:
        'Set channels.matrix.groupPolicy="allowlist" + channels.matrix.groups (and optionally channels.matrix.groupAllowFrom) to restrict rooms',
    },
  });

function resolveMatrixAccountConfigPath(accountId: string, field: string): string {
  return accountId === DEFAULT_ACCOUNT_ID
    ? `channels.matrix.${field}`
    : `channels.matrix.accounts.${accountId}.${field}`;
}

const collectMatrixOpenGroupFindings = createConditionalWarningCollector.findings({
  collectWarnings: (params: { account: ResolvedMatrixAccount; cfg: CoreConfig }): string[] => {
    const warnings = collectMatrixGroupPolicyWarnings(params);
    if (params.account.accountId !== DEFAULT_ACCOUNT_ID) {
      const groupPolicyPath = resolveMatrixAccountConfigPath(
        params.account.accountId,
        "groupPolicy",
      );
      const groupsPath = resolveMatrixAccountConfigPath(params.account.accountId, "groups");
      const groupAllowFromPath = resolveMatrixAccountConfigPath(
        params.account.accountId,
        "groupAllowFrom",
      );
      return warnings.map((warning) =>
        warning
          .replace("channels.matrix.groupPolicy", groupPolicyPath)
          .replace("channels.matrix.groups", groupsPath)
          .replace("channels.matrix.groupAllowFrom", groupAllowFromPath),
      );
    }
    return warnings;
  },
  checkId: "channels.matrix.groups.open",
  severity: "warn",
  title: "Matrix security warning",
});

function normalizeMatrixAcpConversationId(conversationId: string) {
  const target = resolveMatrixTargetIdentity(conversationId);
  if (!target || target.kind !== "room") {
    return null;
  }
  return { conversationId: target.id };
}

function matchesMatrixToolContextRoom(params: {
  target: string;
  toolContext: ChannelThreadingToolContext;
}): boolean {
  const { toolContext } = params;
  if (toolContext.currentChannelProvider && toolContext.currentChannelProvider !== "matrix") {
    return false;
  }
  const currentTarget = toolContext.currentChannelId
    ? resolveMatrixTargetIdentity(toolContext.currentChannelId)
    : null;
  const target = resolveMatrixTargetIdentity(params.target);
  // A Matrix user target can select a different DM room; only verified room IDs may share threads.
  return (
    currentTarget?.kind === "room" && target?.kind === "room" && currentTarget.id === target.id
  );
}

const matrixChannelOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunker: (text, limit) => chunkMarkdownTextWithMode(text, limit, "length"),
  chunkerMode: "markdown",
  textChunkLimit: 4000,
  sanitizeText: ({ text }) => sanitizeAssistantVisibleText(text),
  deliveryCapabilities: {
    durableFinal: {
      text: true,
      media: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
      afterCommit: true,
      reconcileUnknownSend: true,
    },
  },
  presentationCapabilities: matrixPresentationCapabilities,
  shouldSuppressLocalPayloadPromptAsync: shouldSuppressLocalMatrixExecApprovalPrompt,
  ...createRuntimeOutboundDelegates({
    getRuntime: loadMatrixChannelRuntime,
    renderPresentation: {
      resolve: (runtime) => runtime.matrixOutbound.renderPresentation,
      unavailableMessage: "Matrix outbound presentation rendering is unavailable",
    },
    sendPayload: {
      resolve: (runtime) => runtime.matrixOutbound.sendPayload,
      unavailableMessage: "Matrix outbound payload delivery is unavailable",
    },
    sendText: {
      resolve: (runtime) => runtime.matrixOutbound.sendText,
      unavailableMessage: "Matrix outbound text delivery is unavailable",
    },
    sendMedia: {
      resolve: (runtime) => runtime.matrixOutbound.sendMedia,
      unavailableMessage: "Matrix outbound media delivery is unavailable",
    },
    sendPoll: {
      resolve: (runtime) => runtime.matrixOutbound.sendPoll,
      unavailableMessage: "Matrix outbound poll delivery is unavailable",
    },
  }),
};

const matrixMessageAdapterBase = createChannelMessageAdapterFromOutbound({
  id: "matrix",
  outbound: matrixChannelOutbound,
  live: {
    capabilities: {
      draftPreview: true,
      previewFinalization: true,
      progressUpdates: true,
      quietFinalization: true,
    },
    finalizer: {
      capabilities: {
        finalEdit: true,
        normalFallback: true,
        discardPending: true,
        previewReceipt: true,
      },
    },
  },
});

const matrixMessageAdapter = {
  ...matrixMessageAdapterBase,
  durableFinal: {
    ...matrixMessageAdapterBase.durableFinal,
    automaticUnknownSendReconciliation: true,
    capabilities: {
      ...matrixMessageAdapterBase.durableFinal?.capabilities,
      afterCommit: true,
      reconcileUnknownSend: true,
    },
    reconcileUnknownSendKinds: { text: true, media: true },
    reconcileUnknownSend: async (ctx) =>
      await (await loadMatrixChannelRuntime()).reconcileMatrixUnknownSend(ctx),
    afterUnknownSendTerminal: async (ctx) =>
      await (await loadMatrixChannelRuntime()).cleanupMatrixDeliveryPlans({ queueId: ctx.queueId }),
  },
  send: {
    ...matrixMessageAdapterBase.send,
    lifecycle: {
      afterCommit: async (ctx) => {
        if (!ctx.deliveryQueueId) {
          return;
        }
        await (
          await loadMatrixChannelRuntime()
        ).cleanupMatrixDeliveryPlans({
          queueId: ctx.deliveryQueueId,
        });
      },
    },
  },
} satisfies typeof matrixMessageAdapterBase;

export const matrixPlugin: ChannelPlugin<ResolvedMatrixAccount, MatrixProbe> =
  createChatChannelPlugin<ResolvedMatrixAccount, MatrixProbe>({
    base: {
      ...matrixPluginBase,
      meta: { ...matrixPluginBase.meta, markdownCapable: true },
      capabilities: {
        ...matrixPluginBase.capabilities,
        tts: {
          voice: {
            synthesisTarget: "voice-note",
          },
        },
      },
      approvalCapability: matrixApprovalCapability,
      groups: {
        resolveRequireMention: (params) =>
          resolveScopeRequireMention(resolveMatrixGroupScope(params)),
        resolveToolPolicy: (params) => {
          const scope = resolveMatrixGroupScope(params, true);
          if (scope.path.length === 0) {
            return undefined;
          }
          const policy = resolveScopeToolsPolicy(scope);
          return { ...policy, deny: policy?.deny ?? [] };
        },
      },
      conversationBindings: {
        supportsCurrentConversationBinding: true,
        bindingStore: "adapter",
        defaultTopLevelPlacement,
        // Released synchronous runtime setters dispatch here through 2026-12-31.
        setIdleTimeoutBySessionKey: ({ targetSessionKey, accountId, idleTimeoutMs }) =>
          setMatrixThreadBindingIdleTimeoutBySessionKey({
            targetSessionKey,
            accountId: accountId ?? "",
            idleTimeoutMs,
          }).map(projectMatrixConversationBinding),
        setMaxAgeBySessionKey: ({ targetSessionKey, accountId, maxAgeMs }) =>
          setMatrixThreadBindingMaxAgeBySessionKey({
            targetSessionKey,
            accountId: accountId ?? "",
            maxAgeMs,
          }).map(projectMatrixConversationBinding),
        setIdleTimeoutBySessionKeyAsync: async ({ targetSessionKey, accountId, idleTimeoutMs }) =>
          (
            await setMatrixThreadBindingIdleTimeoutBySessionKeyAsync({
              targetSessionKey,
              accountId: accountId ?? "",
              idleTimeoutMs,
            })
          ).map(projectMatrixConversationBinding),
        setMaxAgeBySessionKeyAsync: async ({ targetSessionKey, accountId, maxAgeMs }) =>
          (
            await setMatrixThreadBindingMaxAgeBySessionKeyAsync({
              targetSessionKey,
              accountId: accountId ?? "",
              maxAgeMs,
            })
          ).map(projectMatrixConversationBinding),
      },
      messaging: {
        defaultMarkdownTableMode: "block",
        targetPrefixes: ["matrix"],
        targetIdComparison: "case-sensitive",
        normalizeTarget: normalizeMatrixMessagingTarget,
        resolveDirectTarget: resolveMatrixDirectTarget,
        inferTargetChatType: ({ to }) => {
          const target = resolveMatrixTargetIdentity(to);
          return target ? (target.kind === "user" ? "direct" : "channel") : undefined;
        },
        resolveInboundConversation: resolveMatrixInboundConversation,
        resolveDeliveryTarget: (params) => {
          const parentConversationId = params.parentConversationId?.trim();
          if (parentConversationId && parentConversationId !== params.conversationId.trim()) {
            const parentTarget = resolveMatrixTargetIdentity(parentConversationId);
            if (parentTarget?.kind === "room") {
              return {
                to: `room:${parentTarget.id}`,
                threadId: params.conversationId.trim(),
              };
            }
          }
          const conversationTarget = resolveMatrixTargetIdentity(params.conversationId);
          if (conversationTarget?.kind === "room") {
            return { to: `room:${conversationTarget.id}` };
          }
          return null;
        },
        resolveOutboundSessionRoute: resolveMatrixOutboundSessionRoute,
        prepareConversationRouteOwnersAsync: prepareMatrixConversationRouteOwnersAsync,
        targetResolver: {
          resolveConversationTarget: ({ cfg, accountId, to, signal }) => {
            const target = resolveMatrixTargetIdentity(normalizeMatrixResolvableTarget(to));
            if (
              !target ||
              !(target.kind === "room"
                ? target.id.startsWith("#")
                : isMatrixQualifiedUserId(target.id)) ||
              signal?.aborted
            ) {
              return undefined;
            }
            return Promise.all([loadMatrixClient(), loadMatrixRoomId()])
              .then(([withClient, resolveRoom]) =>
                withClient({ cfg, accountId, signal }, async (client) => {
                  signal?.throwIfAborted();
                  const id = await resolveRoom(client, to, { persistDirectMapping: false });
                  signal?.throwIfAborted();
                  return isMatrixRoomId(id) ? id : undefined;
                }),
              )
              .catch(() => undefined);
          },
          looksLikeId: (raw) => {
            const trimmed = raw.trim();
            if (!trimmed) {
              return false;
            }
            if (/^(matrix:)?[!#@]/i.test(trimmed)) {
              return true;
            }
            return trimmed.includes(":");
          },
          hint: "<room|alias|user>",
        },
      },
      directory: createChannelDirectoryAdapter({
        listPeers: async (params) => {
          const entries = await listMatrixDirectoryPeersFromConfig(params);
          return entries.map((entry) => {
            const raw = entry.id.startsWith("user:") ? entry.id.slice("user:".length) : entry.id;
            const incomplete = !raw.startsWith("@") || !raw.includes(":");
            return incomplete
              ? Object.assign({}, entry, { name: `incomplete id; expected @user:server` })
              : entry;
          });
        },
        listGroups: async (params) => await listMatrixDirectoryGroupsFromConfig(params),
        ...createRuntimeDirectoryLiveAdapter({
          getRuntime: loadMatrixChannelRuntime,
          listPeersLive: (runtime) => runtime.listMatrixDirectoryPeersLive,
          listGroupsLive: (runtime) => runtime.listMatrixDirectoryGroupsLive,
        }),
      }),
      resolver: {
        resolveTargets: async (params) => (await loadMatrixResolver())(params),
      },
      actions: matrixMessageActions,
      message: matrixMessageAdapter,
      secrets: {
        secretTargetRegistryEntries,
        collectRuntimeConfigAssignments,
      },
      bindings: {
        compileConfiguredBinding: ({ conversationId }) =>
          normalizeMatrixAcpConversationId(conversationId),
        matchInboundConversation: ({ compiledBinding, conversationId, parentConversationId }) => {
          const binding = normalizeMatrixAcpConversationId(compiledBinding.conversationId);
          if (!binding) {
            return null;
          }
          if (binding.conversationId === conversationId) {
            return { conversationId, matchPriority: 2 };
          }
          if (
            parentConversationId &&
            parentConversationId !== conversationId &&
            binding.conversationId === parentConversationId
          ) {
            return {
              conversationId: parentConversationId,
              matchPriority: 1,
            };
          }
          return null;
        },
        resolveCommandConversation: (params) => {
          const parentConversationId = [params.originatingTo, params.commandTo, params.fallbackTo]
            .map((candidate) => {
              const trimmed = candidate?.trim();
              if (!trimmed) {
                return undefined;
              }
              const target = resolveMatrixTargetIdentity(trimmed);
              return target?.kind === "room" ? target.id : undefined;
            })
            .find((candidate): candidate is string => Boolean(candidate));
          if (params.threadId) {
            return {
              conversationId: params.threadId,
              ...(parentConversationId ? { parentConversationId } : {}),
            };
          }
          return parentConversationId ? { conversationId: parentConversationId } : null;
        },
      },
      status: createComputedAccountStatusAdapter<ResolvedMatrixAccount, MatrixProbe>({
        defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
        collectStatusIssues: (accounts) => collectStatusIssuesFromLastError("matrix", accounts),
        buildChannelSummary: ({ snapshot }) =>
          buildProbeChannelStatusSummary(snapshot, { baseUrl: snapshot.baseUrl ?? null }),
        probeAccount: async ({ account, timeoutMs, cfg }) => {
          try {
            const runtime = await loadMatrixChannelRuntime();
            const auth = await runtime.resolveMatrixAuth({
              cfg,
              accountId: account.accountId,
            });
            return await runtime.probeMatrix({
              homeserver: auth.homeserver,
              accessToken: auth.accessToken,
              userId: auth.userId,
              deviceId: auth.deviceId,
              timeoutMs: timeoutMs ?? 5_000,
              accountId: account.accountId,
              allowPrivateNetwork: auth.allowPrivateNetwork,
              ssrfPolicy: auth.ssrfPolicy,
              dispatcherPolicy: auth.dispatcherPolicy,
            });
          } catch (err) {
            return { ok: false, error: formatErrorMessage(err), elapsedMs: 0 };
          }
        },
        resolveAccountSnapshot: ({ account, runtime }) => ({
          accountId: account.accountId,
          name: account.name,
          enabled: account.enabled,
          configured: account.configured,
          extra: {
            baseUrl: account.homeserver,
            lastProbeAt: runtime?.lastProbeAt ?? null,
            lastInboundAt: runtime?.lastInboundAt ?? null,
            lastOutboundAt: runtime?.lastOutboundAt ?? null,
          },
        }),
      }),
      gateway: {
        startAccount: async (ctx) => {
          const account = ctx.account;
          ctx.setStatus({
            accountId: account.accountId,
            baseUrl: account.homeserver,
          });
          ctx.log?.info(
            `[${account.accountId}] starting provider (${account.homeserver ?? "matrix"})`,
          );

          const { monitorMatrixProvider } = await loadMatrixMonitorModule();
          return monitorMatrixProvider({
            runtime: ctx.runtime,
            channelRuntime: ctx.channelRuntime,
            abortSignal: ctx.abortSignal,
            mediaMaxMb: account.config.mediaMaxMb,
            initialSyncLimit: account.config.initialSyncLimit,
            replyToMode: account.config.replyToMode,
            accountId: account.accountId,
            setStatus: ctx.setStatus,
          });
        },
      },
      doctor: matrixDoctor,
      heartbeat: {
        sendTyping: ({ cfg, to, accountId }) =>
          sendMatrixHeartbeatTyping(to, true, cfg as CoreConfig, accountId),
        clearTyping: ({ cfg, to, accountId }) =>
          sendMatrixHeartbeatTyping(to, false, cfg as CoreConfig, accountId),
      },
    },
    security: {
      resolveDmPolicy: resolveMatrixDmPolicy,
      collectWarnings: ({ account, cfg }) => {
        const params = { account, cfg: cfg as CoreConfig };
        const findings = collectMatrixOpenGroupFindings(params);
        if (
          params.account.accountId !== DEFAULT_ACCOUNT_ID ||
          params.account.config.autoJoin !== "always"
        ) {
          return findings;
        }
        const autoJoinPath = resolveMatrixAccountConfigPath(params.account.accountId, "autoJoin");
        const autoJoinAllowlistPath = resolveMatrixAccountConfigPath(
          params.account.accountId,
          "autoJoinAllowlist",
        );
        return [
          ...findings,
          `- Matrix invites: autoJoin="always" joins any invited room before message policy applies. Set ${autoJoinPath}="allowlist" + ${autoJoinAllowlistPath} (or ${autoJoinPath}="off") to restrict joins.`,
        ];
      },
    },
    pairing: {
      text: {
        idLabel: "matrixUserId",
        message: PAIRING_APPROVED_MESSAGE,
        normalizeAllowEntry: createPairingPrefixStripper(/^matrix:/i),
        notify: async ({ id, message, cfg, accountId }) => {
          await (
            await loadMatrixChannelRuntime()
          ).sendMessageMatrix(`user:${id}`, message, {
            cfg,
            ...(accountId ? { accountId } : {}),
          });
        },
      },
    },
    threading: {
      matchesToolContextTarget: matchesMatrixToolContextRoom,
      resolveAutoThreadId: ({ to, toolContext }) => {
        const threadId = normalizeOptionalString(toolContext?.currentThreadTs);
        if (!threadId || !toolContext) {
          return undefined;
        }
        return matchesMatrixToolContextRoom({ target: to, toolContext }) ? threadId : undefined;
      },
      resolveReplyToMode: createScopedAccountReplyToModeResolver<
        ReturnType<typeof resolveMatrixAccountConfig>
      >({
        resolveAccount: adaptScopedAccountAccessor(resolveMatrixAccountConfig),
        resolveReplyToMode: (account) => account.replyToMode,
      }),
      buildToolContext: ({ context, hasRepliedRef }) => {
        const currentTarget = context.To;
        return {
          currentChannelId: normalizeOptionalString(currentTarget),
          currentThreadTs:
            context.MessageThreadId != null ? String(context.MessageThreadId) : undefined,
          currentDirectUserId: resolveMatrixDirectUserId({
            from: context.From,
            to: context.To,
            chatType: context.ChatType,
          }),
          hasRepliedRef,
        };
      },
    },
    outbound: matrixChannelOutbound,
  });

import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { createHybridChannelConfigAdapter } from "openclaw/plugin-sdk/channel-config-helpers";
import { createChatChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createChannelMessageAdapterFromOutbound,
  createRuntimeOutboundDelegates,
} from "openclaw/plugin-sdk/channel-outbound";
import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-send-result";
import {
  buildChannelOutboundSessionRoute,
  type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/core";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import {
  chunkTextForOutbound,
  sanitizeAssistantVisibleText,
} from "openclaw/plugin-sdk/text-chunking";
import { tlonChannelConfigSchema } from "./config-schema.js";
import { tlonDoctor } from "./doctor.js";
import { createTlonSetupWizardBase, tlonSetupContract } from "./setup-core.js";
import {
  formatTargetHint,
  normalizeShip,
  normalizeTlonPostId,
  parseTlonTarget,
  requireTlonTarget,
  resolveTlonOutboundTarget,
  resolveTlonReplyTransport,
  resolveTlonSelectedRoot,
  resolveTlonThreadRoot,
  tlonTargetId,
} from "./targets.js";
import { listTlonAccountIds, resolveTlonAccount } from "./types.js";

const TLON_CHANNEL_ID = "tlon" as const;

function resolveTlonActionTarget({
  to,
  target,
  threadId,
  replyTo,
}: Readonly<Record<string, unknown>>) {
  if (threadId == null && replyTo == null) {
    return undefined;
  }
  const peer = requireTlonTarget(to ?? target);
  return { peer, root: resolveTlonSelectedRoot(peer, threadId, replyTo) };
}

function resolveTlonOutboundSessionRoute(params: ChannelOutboundSessionRouteParams) {
  const parsed = parseTlonTarget(params.target);
  if (!parsed) {
    return null;
  }
  const isGroup = parsed.kind !== "dm";
  const peerId = tlonTargetId(parsed);

  return buildChannelOutboundSessionRoute({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "tlon",
    accountId: params.accountId,
    recipientSessionExact: true,
    peer: {
      kind: isGroup ? "group" : "direct",
      id: peerId,
    },
    chatType: isGroup ? "group" : "direct",
    from: parsed.kind === "group" ? `tlon:group:${peerId}` : `tlon:${peerId}`,
    to: `tlon:${peerId}`,
    threadId: resolveTlonThreadRoot(parsed, params.threadId, params.replyToId),
  });
}

const loadTlonChannelRuntime = createLazyRuntimeModule(() => import("./channel.runtime.js"));

const tlonSetupWizardProxy = createTlonSetupWizardBase(
  async (params) => await (await loadTlonChannelRuntime()).tlonSetupWizard.finalize!(params),
);

const tlonConfigAdapter = createHybridChannelConfigAdapter({
  sectionKey: TLON_CHANNEL_ID,
  listAccountIds: listTlonAccountIds,
  resolveAccount: resolveTlonAccount,
  defaultAccountId: () => DEFAULT_ACCOUNT_ID,
  clearBaseFields: ["ship", "code", "url", "name"],
  preserveSectionOnDefaultDelete: true,
  resolveAllowFrom: (account) => account.dmAllowlist,
  formatAllowFrom: (allowFrom) =>
    allowFrom.map((entry) => normalizeShip(String(entry))).filter(Boolean),
});

const tlonChannelOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunker: chunkTextForOutbound,
  chunkerMode: "markdown",
  textChunkLimit: 10000,
  sanitizeText: ({ text }) => sanitizeAssistantVisibleText(text),
  resolveTarget: ({ to }) => resolveTlonOutboundTarget(to),
  deliveryCapabilities: {
    durableFinal: {
      text: true,
      media: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
    },
  },
  ...createRuntimeOutboundDelegates({
    getRuntime: loadTlonChannelRuntime,
    sendText: { resolve: (runtime) => runtime.tlonRuntimeOutbound.sendText },
    sendMedia: { resolve: (runtime) => runtime.tlonRuntimeOutbound.sendMedia },
  }),
};

const tlonMessageAdapter = createChannelMessageAdapterFromOutbound({
  id: TLON_CHANNEL_ID,
  outbound: tlonChannelOutbound,
});

export const tlonPlugin = createChatChannelPlugin<
  ReturnType<typeof resolveTlonAccount>,
  unknown,
  unknown,
  2
>({
  base: {
    id: TLON_CHANNEL_ID,
    meta: {
      id: TLON_CHANNEL_ID,
      label: "Tlon",
      selectionLabel: "Tlon (Urbit)",
      docsPath: "/channels/tlon",
      docsLabel: "tlon",
      blurb: "Decentralized messaging on Urbit",
      aliases: ["urbit"],
      order: 90,
    },
    capabilities: {
      chatTypes: ["direct", "group", "thread"],
      media: true,
      reply: true,
      threads: true,
    },
    setupContract: tlonSetupContract,
    setupWizard: tlonSetupWizardProxy,
    reload: { configPrefixes: ["channels.tlon"] },
    configSchema: tlonChannelConfigSchema,
    config: {
      ...tlonConfigAdapter,
      isConfigured: (account) => account.configured,
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured: account.configured,
          extra: {
            ship: account.ship,
            url: account.url,
          },
        }),
    },
    doctor: tlonDoctor,
    threading: {
      threadAddressing: "message",
      deliveryThreadIds: { send: (args) => resolveTlonActionTarget(args)?.root },
      // Tool completion also projects rejected sends. Keep validation in deliveryThreadIds.send.
      resolveAutoThreadId: ({ to, replyToId }) =>
        resolveTlonReplyTransport({ to, replyToId, replyToIsExplicit: true })?.replyToId,
      operations: {
        reply: {
          action: "send",
          resolveTarget: ({ target, threadId, replyTo }) => {
            const { peer, root } = resolveTlonActionTarget({ target, threadId, replyTo }) ?? {};
            // The thread command takes two explicit spellings of one root.
            if (
              peer?.kind === "group" &&
              threadId != null &&
              replyTo != null &&
              root !== normalizeTlonPostId(threadId)
            ) {
              throw new Error("Use one numeric Tlon root post ID for --thread-id and --reply-to.");
            }
            if (!peer || !root) {
              throw new Error(
                "Use --target with a Tlon channel, DM or club and --thread-id with the root post ID.",
              );
            }
            return { target: tlonTargetId(peer), threadId: root };
          },
        },
      },
      resolveReplyTransport: resolveTlonReplyTransport,
    },
    messaging: {
      targetPrefixes: ["tlon"],
      normalizeTarget: (target) => {
        const parsed = parseTlonTarget(target);
        if (!parsed) {
          return target.trim();
        }
        if (parsed.kind === "dm") {
          return parsed.ship;
        }
        if (parsed.kind === "club") {
          return `club:${parsed.clubId}`;
        }
        return parsed.nest;
      },
      inferTargetChatType: ({ to }) => {
        const target = parseTlonTarget(to);
        return target ? (target.kind === "dm" ? "direct" : "group") : undefined;
      },
      targetResolver: {
        looksLikeId: (target) => Boolean(parseTlonTarget(target)),
        hint: formatTargetHint(),
      },
      resolveOutboundSessionRoute: resolveTlonOutboundSessionRoute,
    },
    message: {
      ...tlonMessageAdapter,
      durableFinal: {
        ...tlonMessageAdapter.durableFinal,
        admitDeferredDelivery: ({ cfg, accountId, to, threadId }) => {
          if (threadId != null) {
            try {
              const peer = requireTlonTarget(to);
              // A group quote can replace the inherited root after queue admission.
              // The sender validates that choice before upload or login.
              if (peer.kind !== "group") {
                const { ship } = resolveTlonAccount(cfg, accountId);
                resolveTlonThreadRoot(
                  peer,
                  threadId,
                  undefined,
                  ship ? normalizeShip(ship) : undefined,
                );
              }
            } catch (error) {
              return {
                status: "permanent_rejection",
                reason: error instanceof Error ? error.message : String(error),
              };
            }
          }
          return { status: "allowed" };
        },
      },
    },
    status: createComputedAccountStatusAdapter<ReturnType<typeof resolveTlonAccount>>({
      defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
      collectStatusIssues: (accounts) => {
        return accounts.flatMap((account) => {
          if (!account.configured) {
            return [
              {
                channel: TLON_CHANNEL_ID,
                accountId: account.accountId,
                kind: "config",
                message: "Account not configured (missing ship, code, or url)",
              },
            ];
          }
          return [];
        });
      },
      buildChannelSummary: ({ snapshot }) => {
        const s = snapshot as { configured?: boolean; ship?: string; url?: string };
        return {
          configured: s.configured ?? false,
          ship: s.ship ?? null,
          url: s.url ?? null,
        };
      },
      probeAccount: async ({ account, timeoutMs }) => {
        if (!account.configured || !account.ship || !account.url || !account.code) {
          return { ok: false, error: "Not configured" };
        }
        return await (await loadTlonChannelRuntime()).probeTlonAccount(account as never, timeoutMs);
      },
      resolveAccountSnapshot: ({ account }) => ({
        accountId: account.accountId,
        name: account.name ?? undefined,
        enabled: account.enabled,
        configured: account.configured,
        extra: {
          ship: account.ship,
          url: account.url,
        },
      }),
    }),
    gateway: {
      apiVersion: 2,
      startAccount: async (ctx) =>
        await (await loadTlonChannelRuntime()).startTlonGatewayAccount(ctx),
    },
  },
  outbound: tlonChannelOutbound,
});

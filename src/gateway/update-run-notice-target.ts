import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isConfiguredCommandOwner,
  prepareCommandOwnerAuthority,
} from "../auto-reply/command-owner-facts.js";
import { createAccountActionGate } from "../channels/plugins/account-action-gate.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import { getChannelPlugin } from "../channels/plugins/index.js";
import { resolveSessionThreadInfo } from "../channels/plugins/session-conversation.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionDeliveryRoute } from "../infra/session-delivery-queue.records.js";
import { recordUpdateRunVerificationAsync as recordUpdateRunVerification } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { normalizeAccountId } from "../routing/session-key.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../utils/delivery-context.read.js";
import {
  type DeliveryContext,
  hasDeliveryTargetFields,
  mergeDeliveryContext,
} from "../utils/delivery-context.shared.js";
import { isInternalMessageChannel } from "../utils/message-channel.js";
import { resolveGatewayLifecycleNoticeRoute } from "./server-restart-sentinel-notice.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type NoticeSession = Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>;
const log = createSubsystemLogger("gateway/update-run");
type NoticeDestination =
  | { kind: "route"; route: SessionDeliveryRoute }
  | { kind: "internal"; session: NoticeSession & { entry: SessionEntry } }
  | { kind: "none"; reason: string };
type NoticeTarget =
  | (Extract<NoticeDestination, { kind: "route" }> & {
      owner: Awaited<ReturnType<typeof prepareCommandOwnerAuthority>>;
    })
  | Exclude<NoticeDestination, { kind: "route" }>;

function resolveUpdateNoticeAccount(cfg: OpenClawConfig, route: SessionDeliveryRoute): string {
  const plugin = route.accountId ? undefined : getChannelPlugin(route.channel);
  return normalizeAccountId(
    route.accountId ?? (plugin ? resolveChannelDefaultAccountId({ plugin, cfg }) : undefined),
  );
}

function isUpdateNoticeSendEnabled(cfg: OpenClawConfig, route: SessionDeliveryRoute): boolean {
  const channel = asOptionalRecord(cfg.channels?.[route.channel]);
  const accountId = resolveUpdateNoticeAccount(cfg, route);
  const account = asOptionalRecord(
    resolveChannelAccountEntry(
      asOptionalRecord(channel?.accounts),
      accountId,
      route.channel,
      normalizeAccountId,
    ),
  );
  const baseSendMessage = asOptionalRecord(channel?.actions)?.sendMessage;
  const accountSendMessage = asOptionalRecord(account?.actions)?.sendMessage;
  return createAccountActionGate({
    baseActions: {
      sendMessage: typeof baseSendMessage === "boolean" ? baseSendMessage : undefined,
    },
    accountActions: {
      sendMessage: typeof accountSendMessage === "boolean" ? accountSendMessage : undefined,
    },
  })("sendMessage");
}

async function prepareUpdateNoticeOwner(
  cfg: OpenClawConfig,
  route: SessionDeliveryRoute,
  env?: NodeJS.ProcessEnv,
) {
  const requester = { ...route, senderId: route.to };
  if (isConfiguredCommandOwner(cfg, requester)) {
    return await prepareCommandOwnerAuthority(cfg, requester, { env });
  }
  if (route.chatType !== "direct") {
    return undefined;
  }
  const plugin = getChannelPlugin(route.channel);
  const targetKind = plugin?.messaging?.inferTargetChatType?.({ to: route.to });
  if (targetKind && targetKind !== "direct") {
    return undefined;
  }
  const owner = await prepareCommandOwnerAuthority(cfg, requester, { env });
  if (owner.source) {
    return owner;
  }
  // Only a channel-proven direct recipient can be translated into a sender identity.
  if (targetKind !== "direct" || !plugin?.config.formatAllowFrom) {
    return undefined;
  }
  const target = plugin.messaging?.normalizeTarget?.(route.to) ?? route.to;
  const senderIds = plugin.config.formatAllowFrom({
    cfg,
    accountId: route.accountId,
    allowFrom: [target],
  });
  for (const senderId of senderIds) {
    const translatedOwner = await prepareCommandOwnerAuthority(
      cfg,
      { ...route, senderId },
      { env },
    );
    if (translatedOwner.source) {
      return translatedOwner;
    }
  }
  return undefined;
}

async function prepareUpdateRunNoticeTarget(
  cfg: OpenClawConfig,
  target: NoticeDestination,
  env?: NodeJS.ProcessEnv,
): Promise<NoticeTarget> {
  if (target.kind !== "route") {
    return target;
  }
  const route = { ...target.route, accountId: resolveUpdateNoticeAccount(cfg, target.route) };
  if (!isUpdateNoticeSendEnabled(cfg, route)) {
    return {
      kind: "none",
      reason: `update lifecycle notices are disabled by ${route.channel} actions.sendMessage policy`,
    };
  }
  const owner = await prepareUpdateNoticeOwner(cfg, route, env);
  return owner
    ? authorizeUpdateRunNoticeTarget(cfg, { kind: "route", route, owner })
    : { kind: "none", reason: "target is not a current command owner" };
}

export function authorizeUpdateRunNoticeTarget(
  cfg: OpenClawConfig,
  target: NoticeTarget,
): NoticeTarget {
  if (target.kind === "route" && !isUpdateNoticeSendEnabled(cfg, target.route)) {
    return {
      kind: "none",
      reason: `update lifecycle notices are disabled by ${target.route.channel} actions.sendMessage policy`,
    };
  }
  return target.kind === "route" && !target.owner.isCurrent(cfg)
    ? { kind: "none", reason: "target is not a current command owner" }
    : target;
}

export async function recordUpdateRunNoticeSkipped(
  runId: string | undefined,
  reason: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  log.warn(`lifecycle notice skipped: ${reason}`, { runId });
  if (runId) {
    await recordUpdateRunVerification(runId, { noticeDelivered: false }, { env });
  }
}

/** Resolve the origin once; internal sessions intentionally have no external delivery context. */
export async function resolveUpdateRunNoticeTarget(params: {
  cfg: OpenClawConfig;
  sessionKey?: string;
  explicitDeliveryContext?: DeliveryContext;
  capturedDestinationOnly?: boolean;
  threadId?: string;
  session?: NoticeSession;
  env?: NodeJS.ProcessEnv;
}): Promise<NoticeTarget> {
  const session =
    params.session ??
    (params.sessionKey
      ? await loadGatewaySessionEntryReadOnlyInWorker({
          cfg: params.cfg,
          key: params.sessionKey,
          env: params.env,
          excludeInternalEffects: true,
        })
      : undefined);
  const routingKey = params.sessionKey ?? session?.canonicalKey;
  const { baseSessionKey, threadId } = resolveSessionThreadInfo(routingKey);
  let context = deliveryContextFromSession(session?.entry);
  let chatType = sessionDeliveryOrigin(session?.entry)?.chatType ?? "direct";
  if (!hasDeliveryTargetFields(context) && baseSessionKey && baseSessionKey !== routingKey) {
    const { entry } = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: params.cfg,
      key: baseSessionKey,
      env: params.env,
      excludeInternalEffects: true,
    });
    chatType =
      sessionDeliveryOrigin(session?.entry)?.chatType ??
      sessionDeliveryOrigin(entry)?.chatType ??
      "direct";
    context = mergeDeliveryContext(context, deliveryContextFromSession(entry));
  }
  const origin =
    params.capturedDestinationOnly && hasDeliveryTargetFields(params.explicitDeliveryContext)
      ? params.explicitDeliveryContext
      : mergeDeliveryContext(params.explicitDeliveryContext, context);
  if (
    isInternalMessageChannel(origin?.channel) ||
    (!origin?.channel && session?.entry?.delivery?.kind !== "external")
  ) {
    return session?.entry
      ? { kind: "internal", session: { ...session, entry: session.entry } }
      : { kind: "none", reason: "no delivery target" };
  }
  if (params.capturedDestinationOnly && !hasDeliveryTargetFields(params.explicitDeliveryContext)) {
    return { kind: "none", reason: "the acknowledged update destination was not recorded" };
  }
  if (params.capturedDestinationOnly && !params.explicitDeliveryContext?.accountId) {
    return { kind: "none", reason: "the acknowledged channel account was not recorded" };
  }
  const route = await resolveGatewayLifecycleNoticeRoute({
    cfg: params.cfg,
    deliveryContext: origin,
    // Ambient recovery keeps the persisted system route thread; origin keys can supply hints.
    threadId: params.threadId ?? (params.sessionKey ? threadId : undefined),
  });
  return await prepareUpdateRunNoticeTarget(
    params.cfg,
    route
      ? { kind: "route", route: { ...route, chatType } }
      : { kind: "none", reason: "no delivery target" },
    params.env,
  );
}

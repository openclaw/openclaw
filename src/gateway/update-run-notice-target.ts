import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isConfiguredCommandOwner,
  prepareCommandOwnerAuthority,
} from "../auto-reply/command-owner-facts.js";
import { createAccountActionGate } from "../channels/plugins/account-action-gate.js";
import { getChannelPlugin } from "../channels/plugins/index.js";
import { resolveSessionThreadInfo } from "../channels/plugins/session-conversation.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureLifecycleNoticeThread,
  captureRestartNoticeThread,
  resolveLifecycleNoticeAccount,
  resolveLifecycleNoticeRoute,
  restartNoticeDelivery,
} from "../infra/outbound/lifecycle-notice-route.js";
import type { SessionDeliveryRoute } from "../infra/session-delivery-queue.records.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import type { LifecycleNoticeThread } from "../infra/update-run-schema.js";
import { recordUpdateRunVerificationAsync as recordUpdateRunVerification } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { stringifyRouteThreadId } from "../plugin-sdk/channel-route.js";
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
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type NoticeSession = Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>;
const log = createSubsystemLogger("gateway/update-run");
type NoticeDestination =
  | {
      kind: "route";
      route: SessionDeliveryRoute;
      deliveryContext: NonNullable<UpdateRunRecord["origin"]["deliveryContext"]>;
    }
  | { kind: "internal"; session: NoticeSession & { entry: SessionEntry } }
  | { kind: "none"; reason: string };
type NoticeTarget =
  | (Extract<NoticeDestination, { kind: "route" }> & {
      owner: Awaited<ReturnType<typeof prepareCommandOwnerAuthority>>;
    })
  | Exclude<NoticeDestination, { kind: "route" }>;

function isUpdateNoticeSendEnabled(cfg: OpenClawConfig, route: SessionDeliveryRoute): boolean {
  const channel = asOptionalRecord(cfg.channels?.[route.channel]);
  const accountId = resolveLifecycleNoticeAccount(cfg, route);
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
  const route = { ...target.route, accountId: resolveLifecycleNoticeAccount(cfg, target.route) };
  if (!isUpdateNoticeSendEnabled(cfg, route)) {
    return {
      kind: "none",
      reason: `update lifecycle notices are disabled by ${route.channel} actions.sendMessage policy`,
    };
  }
  const owner = await prepareUpdateNoticeOwner(cfg, route, env);
  return owner
    ? authorizeUpdateRunNoticeTarget(cfg, {
        kind: "route",
        route,
        owner,
        deliveryContext: { ...target.deliveryContext, accountId: route.accountId },
      })
    : { kind: "none", reason: "target is not a current command owner" };
}

export function checkCapturedNoticeTarget(
  target: NoticeTarget,
  captured?: LifecycleNoticeThread,
): NoticeTarget {
  // External delivery verifies the owner at enqueue. Internal appends bypass
  // that check and can never consume a captured external notice.
  return captured && target.kind === "internal"
    ? { kind: "none", reason: "the captured thread cannot be delivered to an internal session" }
    : target;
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

type NoticeOriginParams = {
  cfg: OpenClawConfig;
  sessionKey?: string;
  explicitDeliveryContext?: DeliveryContext;
  threadId?: string;
  captured?: LifecycleNoticeThread;
  session?: NoticeSession;
  env?: NodeJS.ProcessEnv;
};

async function resolveNoticeOrigin(params: NoticeOriginParams) {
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
  // A saved address can carry the entire topic. Absence of a separate ID
  // is part of that address, even after the session moves to another thread.
  if (params.captured) {
    return { session, origin: params.explicitDeliveryContext, chatType, threadId: params.threadId };
  }
  const origin = mergeDeliveryContext(params.explicitDeliveryContext, context);
  return {
    session,
    origin,
    chatType,
    threadId: params.threadId ?? (params.sessionKey ? threadId : undefined),
  };
}

export async function prepareRestartNotice(params: NoticeOriginParams) {
  const { cfg, explicitDeliveryContext, threadId } = params;
  const resolved = params.sessionKey
    ? await resolveNoticeOrigin(params).catch(() => undefined)
    : undefined;
  const noticeThread = resolved
    ? await captureRestartNoticeThread(cfg, resolved.origin, resolved.threadId)
    : undefined;
  return {
    ...restartNoticeDelivery(
      resolved?.origin ?? explicitDeliveryContext,
      resolved?.threadId ?? threadId,
      noticeThread,
    ),
    noticeThread,
  };
}

export async function prepareUpdateRunNotice(
  cfg: OpenClawConfig,
  sessionKey?: string,
): Promise<{ target: NoticeTarget; sessionKey?: string; noticeThread?: LifecycleNoticeThread }> {
  try {
    const target = await resolveUpdateRunNoticeTarget({ cfg, sessionKey });
    const noticeThread =
      target.kind === "route" ? await captureLifecycleNoticeThread(cfg, target.route) : undefined;
    return { target, sessionKey, noticeThread };
  } catch {
    // Keep the requester, but no return address. A later lookup of the same
    // session could send this update to a different conversation.
    return { target: { kind: "none", reason: "could not resolve the update notice destination" } };
  }
}

export async function resolveUpdateRunNoticeTarget(
  params: NoticeOriginParams,
): Promise<NoticeTarget> {
  const { session, origin, chatType, threadId } = await resolveNoticeOrigin(params);
  if (
    isInternalMessageChannel(origin?.channel) ||
    (!origin?.channel && session?.entry?.delivery?.kind !== "external")
  ) {
    return session?.entry
      ? { kind: "internal", session: { ...session, entry: session.entry } }
      : { kind: "none", reason: "no delivery target" };
  }
  const capturedThread = stringifyRouteThreadId(threadId ?? origin?.threadId);
  const deliveryContext = { ...origin, threadId: capturedThread };
  const route = await resolveLifecycleNoticeRoute({
    cfg: params.cfg,
    deliveryContext,
    threadId: capturedThread,
  });
  return await prepareUpdateRunNoticeTarget(
    params.cfg,
    route
      ? {
          kind: "route",
          route: { ...route, chatType },
          deliveryContext: { ...deliveryContext, channel: route.channel, to: route.to },
        }
      : { kind: "none", reason: "no delivery target" },
    params.env,
  );
}

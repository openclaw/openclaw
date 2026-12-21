import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import type { DeliveryContext } from "../../utils/delivery-context.shared.js";
import type { LifecycleNoticeThread } from "../update-run-schema.js";
import { prepareDeferredDeliveryAdmission } from "./deferred-delivery-admission.js";
import { resolveOutboundTarget } from "./targets.js";

export type LifecycleNoticeRoute = {
  channel: string;
  to: string;
  accountId?: string;
  replyToId?: string;
  threadId?: string;
};

export function resolveLifecycleNoticeAccount(
  cfg: OpenClawConfig,
  route: LifecycleNoticeRoute,
): string {
  const plugin = route.accountId ? undefined : getChannelPlugin(route.channel);
  return normalizeAccountId(
    route.accountId ?? (plugin ? resolveChannelDefaultAccountId({ plugin, cfg }) : undefined),
  );
}

export async function resolveLifecycleNoticeRoute(params: {
  cfg: OpenClawConfig;
  deliveryContext?: DeliveryContext;
  threadId?: string;
}): Promise<LifecycleNoticeRoute | undefined> {
  const origin = params.deliveryContext;
  const channel = origin?.channel ? normalizeChannelId(origin.channel) : null;
  if (!channel || !origin?.to) {
    return undefined;
  }
  const resolved = await resolveOutboundTarget({
    cfg: params.cfg,
    channel,
    to: origin.to,
    accountId: origin.accountId,
    mode: "implicit",
  });
  if (!resolved.ok) {
    return undefined;
  }
  const threadId = params.threadId ?? stringifyRouteThreadId(origin.threadId);
  const transport = getChannelPlugin(channel)?.threading?.resolveReplyTransport?.({
    cfg: params.cfg,
    accountId: origin.accountId,
    threadId,
  });
  return {
    channel,
    to: resolved.to,
    accountId: origin.accountId,
    replyToId: transport?.replyToId ?? undefined,
    threadId:
      transport && Object.hasOwn(transport, "threadId")
        ? stringifyRouteThreadId(transport.threadId)
        : threadId,
  };
}

export async function captureLifecycleNoticeThread(
  cfg: OpenClawConfig,
  route: LifecycleNoticeRoute,
): Promise<LifecycleNoticeThread | undefined> {
  const { channel, to, threadId } = route;
  const target = { channel, to, threadId, accountId: resolveLifecycleNoticeAccount(cfg, route) };
  try {
    const admit = await prepareDeferredDeliveryAdmission({ ...target, cfg, phase: "live" });
    const result = admit();
    if (result.status !== "allowed" || !result.prepareDeliveryThreadOwner) {
      return undefined;
    }
    const ownerId = await result.prepareDeliveryThreadOwner();
    const resolvedTo = await result.resolveNoticeRecipient?.("capture");
    if (result.resolveNoticeRecipient && !resolvedTo) {
      return target;
    }
    return { ...target, ownerId, ...(resolvedTo ? { resolvedTo } : {}) };
  } catch {
    // A missing owner records a failed capture. A later config must never
    // supply a replacement bot to a restart that already chose its destination.
    return target;
  }
}

export function restartNoticeDelivery(
  deliveryContext: DeliveryContext | undefined,
  threadId: string | undefined,
  noticeThread: LifecycleNoticeThread | undefined,
) {
  // The sentinel stores the logical thread separately. Its transport can use a
  // reply ID, and the session or default account can change before startup.
  return {
    deliveryContext: noticeThread
      ? { channel: noticeThread.channel, to: noticeThread.to, accountId: noticeThread.accountId }
      : deliveryContext,
    threadId: threadId ?? stringifyRouteThreadId(deliveryContext?.threadId),
  };
}

export async function captureRestartNoticeThread(
  cfg: OpenClawConfig,
  deliveryContext?: DeliveryContext,
  threadId?: string,
): Promise<LifecycleNoticeThread | undefined> {
  try {
    const route = await resolveLifecycleNoticeRoute({ cfg, deliveryContext, threadId });
    return route ? await captureLifecycleNoticeThread(cfg, route) : undefined;
  } catch {
    // Losing the return route cannot abort a restart or a committed config change.
    return undefined;
  }
}

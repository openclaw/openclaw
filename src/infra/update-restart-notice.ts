import { mergeDeliveryContext } from "../utils/delivery-context.shared.js";
import type { UpdateRestartSentinelMeta } from "./update-restart-sentinel-payload.js";
import type { UpdateRunRecord } from "./update-run-record.js";

export function resolveUpdateRestartNoticeMeta(
  run: Pick<UpdateRunRecord, "origin"> | undefined,
  meta: UpdateRestartSentinelMeta,
): UpdateRestartSentinelMeta {
  const sessionKey = meta.sessionKey ?? run?.origin.sessionKey;
  const originDelivery =
    !meta.sessionKey || meta.sessionKey === run?.origin.sessionKey
      ? run?.origin.deliveryContext
      : undefined;
  const resolvedMeta = { ...meta, ...(sessionKey ? { sessionKey } : {}) };
  if (!originDelivery) {
    return resolvedMeta;
  }
  const route = mergeDeliveryContext(
    {
      ...meta.deliveryContext,
      ...(meta.threadId != null ? { threadId: meta.threadId } : {}),
    },
    originDelivery,
  );
  if (!route) {
    return resolvedMeta;
  }
  const { threadId, ...deliveryContext } = route;
  return {
    ...resolvedMeta,
    deliveryContext,
    ...(run?.origin.noticeThread ? { noticeThread: run.origin.noticeThread } : {}),
    ...(threadId != null ? { threadId: String(threadId) } : {}),
  };
}

export function shouldPublishUpdateRestartNotice(
  run: Pick<UpdateRunRecord, "trigger" | "origin"> | undefined,
  meta: UpdateRestartSentinelMeta,
): boolean {
  return !(
    run?.trigger === "cli" &&
    !run.origin.sessionKey &&
    !run.origin.deliveryContext &&
    !meta.sessionKey?.trim() &&
    !meta.deliveryContext &&
    meta.threadId == null &&
    !meta.note?.trim()
  );
}

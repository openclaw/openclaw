import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfig } from "../config/io.js";
import { parseNodeEventPayload } from "./server-node-event-source.js";
import type {
  NodeEvent,
  NodeEventContext,
  NodeEventHandleResult,
} from "./server-node-events-types.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

export async function handleNodeChatSubscription(
  ctx: NodeEventContext,
  nodeId: string,
  evt: NodeEvent,
  connId?: string,
): Promise<NodeEventHandleResult | undefined> {
  const sessionKey = normalizeOptionalString(parseNodeEventPayload(evt.payloadJSON)?.sessionKey);
  if (!sessionKey) {
    return undefined;
  }
  const { canonicalKey } = resolveSessionStoreIdentity({ cfg: getRuntimeConfig(), sessionKey });
  if (evt.event === "chat.subscribe") {
    const subscribed = await ctx.nodeSubscribe(nodeId, canonicalKey, connId);
    return {
      ok: true,
      event: evt.event,
      handled: subscribed,
      reason: subscribed ? "subscribed" : "operator_read_required",
    };
  }
  await ctx.nodeUnsubscribe(nodeId, canonicalKey, connId);
  return undefined;
}

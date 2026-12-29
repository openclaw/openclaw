import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { NODE_PRESENCE_ALIVE_REASONS } from "../../packages/gateway-protocol/src/node-presence.js";
import type { NodePresenceAliveReason } from "../../packages/gateway-protocol/src/schema/nodes.js";

export const NODE_PRESENCE_ALIVE_EVENT = "node.presence.alive";

export const NODE_PRESENCE_ACTIVITY_EVENT = "node.presence.activity";

const NODE_PRESENCE_ALIVE_REASON_SET = new Set<string>(Object.values(NODE_PRESENCE_ALIVE_REASONS));

export function normalizeNodePresenceAliveReason(value: unknown): NodePresenceAliveReason {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (normalized && NODE_PRESENCE_ALIVE_REASON_SET.has(normalized)) {
    return normalized as NodePresenceAliveReason;
  }
  return "background";
}

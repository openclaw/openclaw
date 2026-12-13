import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { QueueMode } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { QueueDropPolicy } from "./types.js";

const queueModes = new Map<string, QueueMode>([
  ["interrupt", "interrupt"],
  ["interrupts", "interrupt"],
  ["abort", "interrupt"],
  ["steer", "steer"],
  ["steering", "steer"],
  ["followup", "followup"],
  ["follow-ups", "followup"],
  ["followups", "followup"],
  ["collect", "collect"],
  ["coalesce", "collect"],
]);
const persistedQueueModes = /* @__PURE__ */ new Map<string, QueueMode>([
  ...queueModes,
  ["queue", "steer"],
  ["queued", "steer"],
  ["steer+backlog", "followup"],
  ["steer-backlog", "followup"],
  ["steer_backlog", "followup"],
]);
const queueDropPolicies = new Map<string, QueueDropPolicy>([
  ["old", "old"],
  ["oldest", "old"],
  ["new", "new"],
  ["newest", "new"],
  ["summarize", "summarize"],
  ["summary", "summarize"],
]);

export function normalizeQueueMode(raw?: string): QueueMode | undefined {
  return queueModes.get(normalizeOptionalLowercaseString(raw) ?? "");
}

export function normalizePersistedQueueMode(raw?: string): QueueMode | undefined {
  return persistedQueueModes.get(normalizeOptionalLowercaseString(raw) ?? "");
}

export function normalizeQueueDropPolicy(raw?: string): QueueDropPolicy | undefined {
  return queueDropPolicies.get(normalizeOptionalLowercaseString(raw) ?? "");
}

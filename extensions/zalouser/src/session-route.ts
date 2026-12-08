import {
  buildChannelOutboundSessionRoute,
  stripChannelTargetPrefix,
  type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/core";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

export function normalizeZalouserTarget(raw: string): string | undefined {
  const trimmed = stripChannelTargetPrefix(raw, "zalouser", "zlu");
  if (!trimmed) {
    return undefined;
  }

  const lower = normalizeLowercaseStringOrEmpty(trimmed);
  for (const [prefix, kind] of [
    ["group:", "group"],
    ["g:", "group"],
    ["user:", "user"],
    ["dm:", "user"],
    ["u:", "user"],
  ] as const) {
    if (lower.startsWith(prefix)) {
      const id = trimmed.slice(prefix.length).trim();
      return id ? `${kind}:${id}` : undefined;
    }
  }
  if (/^g-\S+$/i.test(trimmed)) {
    return `group:${trimmed}`;
  }
  if (/^u-\S+$/i.test(trimmed)) {
    return `user:${trimmed}`;
  }

  return trimmed;
}

// Zalo thread ids do not encode the chat kind: a bare id is a user thread, and `group:`
// is the only marker of a group. Every stored or reply address is built here.
export function formatZalouserTarget(kind: "direct" | "group", id: string): string {
  return kind === "group" ? `zalouser:group:${id}` : `zalouser:${id}`;
}

export function parseZalouserOutboundTarget(raw: string): {
  threadId: string;
  isGroup: boolean;
} {
  const normalized = normalizeZalouserTarget(raw);
  if (!normalized) {
    throw new Error("Zalouser target is required");
  }
  if (normalized.startsWith("group:")) {
    const threadId = normalized.slice("group:".length);
    return { threadId, isGroup: true };
  }
  if (normalized.startsWith("user:")) {
    const threadId = normalized.slice("user:".length);
    return { threadId, isGroup: false };
  }
  // Backward-compatible fallback for bare IDs.
  // Group sends should use explicit `group:<id>` targets.
  return { threadId: normalized, isGroup: false };
}

export function parseZalouserDirectoryGroupId(raw: string): string {
  const normalized = normalizeZalouserTarget(raw);
  if (!normalized) {
    throw new Error("Zalouser group target is required");
  }
  if (normalized.startsWith("group:")) {
    return normalized.slice("group:".length);
  }
  if (normalized.startsWith("user:")) {
    throw new Error("Zalouser group members lookup requires a group target (group:<id>)");
  }
  return normalized;
}

export function resolveZalouserOutboundSessionRoute(params: ChannelOutboundSessionRouteParams) {
  const normalized = normalizeZalouserTarget(params.target);
  if (!normalized) {
    return null;
  }
  const kind = normalized.startsWith("group:") ? "group" : "direct";
  const peerId = normalized.replace(/^(group|user):/i, "");
  const address = formatZalouserTarget(kind, peerId);
  return buildChannelOutboundSessionRoute({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "zalouser",
    accountId: params.accountId,
    recipientSessionExact: kind === "group",
    peer: { kind, id: peerId },
    chatType: kind,
    from: address,
    to: address,
  });
}

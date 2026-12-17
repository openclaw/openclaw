import { isReplyPayloadTargetSuppressed } from "../../auto-reply/reply-payload.js";
import { isSingleUseReplyToMode } from "../../auto-reply/reply/reply-reference.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type { OutboundReplyFacts } from "../../channels/message/types.js";
import type { ReplyToMode } from "../../config/types.js";

export type ReplyToOverride = {
  replyToId?: string | null | undefined;
  replyToIdSource?: ReplyToResolution["source"] | undefined;
};

export type ReplyToResolution = {
  replyToId?: string;
  source?: "explicit" | "implicit";
};

export function normalizeOutboundReplyFacts(params: {
  reply?: Readonly<OutboundReplyFacts & { mode?: ReplyToMode }>;
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
}): OutboundReplyFacts | undefined {
  const reply = params.reply;
  if (reply?.source === "explicit") {
    return reply;
  }
  const replyToId = reply?.replyToId ?? params.replyToId ?? undefined;
  const mode = reply?.mode ?? params.replyToMode ?? "all";
  return replyToId && mode !== "off"
    ? { source: "implicit", replyToId, mode: mode === "all" ? "all" : "first" }
    : undefined;
}

export function createReplyToFanout(params: {
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
  replyToIdSource?: ReplyToResolution["source"];
}): () => string | undefined {
  let current = params.replyToId || undefined;
  const singleUse =
    params.replyToIdSource !== "explicit" &&
    params.replyToMode !== undefined &&
    isSingleUseReplyToMode(params.replyToMode);
  return () => {
    const value = current;
    if (singleUse) {
      current = undefined;
    }
    return value;
  };
}

export function createReplyToDeliveryPolicy(params: {
  reply?: OutboundReplyFacts;
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
}): {
  resolveCurrentReplyTo: (payload: ReplyPayload) => ReplyToResolution;
  applyReplyToConsumption: <T extends ReplyToOverride>(overrides: T) => T;
} {
  let reply = normalizeOutboundReplyFacts(params);
  const singleUseReplyTo = reply?.source === "implicit" && isSingleUseReplyToMode(reply.mode);

  const resolveCurrentReplyTo = (payload: ReplyPayload): ReplyToResolution => {
    if (isReplyPayloadTargetSuppressed(payload)) {
      return {};
    }
    if (payload.replyToId != null) {
      return payload.replyToId ? { replyToId: payload.replyToId, source: "explicit" } : {};
    }
    if (!reply) {
      return {};
    }
    return { replyToId: reply.replyToId, source: reply.source };
  };

  const applyReplyToConsumption = <T extends ReplyToOverride>(overrides: T): T => {
    if (overrides.replyToIdSource !== "implicit" || !overrides.replyToId || !singleUseReplyTo) {
      return overrides;
    }
    if (!reply) {
      return { ...overrides, replyToId: undefined };
    }
    reply = undefined;
    return overrides;
  };

  return { resolveCurrentReplyTo, applyReplyToConsumption };
}

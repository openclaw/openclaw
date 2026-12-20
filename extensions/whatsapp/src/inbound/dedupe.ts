import { createHash } from "node:crypto";
import {
  isHostedLidUser,
  isHostedPnUser,
  isJidGroup,
  jidDecode,
  jidEncode,
  jidNormalizedUser,
} from "baileys";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getOptionalWhatsAppRuntime } from "../runtime.js";

const RECENT_OUTBOUND_MESSAGE_TTL_MS = 20 * 60_000;
const MAX_REACTORS_PER_MESSAGE = 128;
const RECENT_OUTBOUND_MESSAGE_MAX = 5000;
const recentOutboundMessages = createDedupeCache({
  ttlMs: RECENT_OUTBOUND_MESSAGE_TTL_MS,
  maxSize: RECENT_OUTBOUND_MESSAGE_MAX,
});

function buildMessageKey(params: {
  accountId: string;
  remoteJid: string;
  messageId: string;
}): string | null {
  const accountId = params.accountId.trim();
  const rawRemoteJid = params.remoteJid.trim();
  const hostedPhone = isHostedPnUser(rawRemoteJid);
  let remoteJid: string;
  if (hostedPhone || isHostedLidUser(rawRemoteJid)) {
    const decodedJid = jidDecode(rawRemoteJid);
    if (!decodedJid) {
      return null;
    }
    remoteJid = jidEncode(decodedJid.user, hostedPhone ? "s.whatsapp.net" : "lid");
  } else {
    remoteJid = jidNormalizedUser(rawRemoteJid);
  }
  const messageId = params.messageId.trim();
  if (!accountId || !remoteJid || !messageId || messageId === "unknown") {
    return null;
  }
  return `${accountId}:${remoteJid}:${messageId}`;
}

export function resetWebInboundDedupe(): void {
  recentOutboundMessages.clear();
}

export function rememberRecentOutboundMessage(params: {
  accountId: string;
  remoteJid: string;
  messageId: string;
}): void {
  const key = buildMessageKey(params);
  if (!key) {
    return;
  }
  recentOutboundMessages.check(key);
}

export function isRecentOutboundMessage(params: {
  accountId: string;
  remoteJid: string;
  alternateRemoteJid?: string;
  messageId: string;
}): boolean {
  const key = buildMessageKey(params);
  if (!key) {
    return false;
  }
  if (recentOutboundMessages.peek(key)) {
    return true;
  }
  if (!params.alternateRemoteJid || isJidGroup(params.remoteJid)) {
    return false;
  }
  const alternateKey = buildMessageKey({
    ...params,
    remoteJid: params.alternateRemoteJid,
  });
  return alternateKey !== null && recentOutboundMessages.peek(alternateKey);
}

const reportFeedbackError = createPluginStateErrorReporter(
  getOptionalWhatsAppRuntime,
  "whatsapp",
  "reaction-feedback",
  "Could not persist WhatsApp reaction feedback",
  () => ({}),
);

type FeedbackTarget = {
  accountId: string;
  remoteJid: string;
  messageId: string;
  self: string;
};

type GroupFeedback = { members: Record<string, Feedback> };
type Feedback = { emoji: string; timestampMs: number };

function openFeedbackTarget(params: FeedbackTarget) {
  const key = buildMessageKey(params);
  if (!key || !params.self.trim()) {
    return undefined;
  }
  const store = getOptionalWhatsAppRuntime()?.state.openKeyedStoreV2<
    true | Feedback | GroupFeedback
  >({
    namespace: "whatsapp.reaction-feedback",
    maxEntries: RECENT_OUTBOUND_MESSAGE_MAX,
    overflowPolicy: "evict-oldest",
  });
  if (!store) {
    return undefined;
  }
  const digest = createHash("sha256")
    .update(JSON.stringify([params.self, key]))
    .digest("hex");
  return { store, digest };
}

export async function recordFeedbackTarget(params: FeedbackTarget): Promise<void> {
  try {
    const target = openFeedbackTarget(params);
    if (target) {
      await target.store.registerIfAbsent(target.digest, true);
    }
  } catch (error) {
    reportFeedbackError(error);
  }
}

const feedbackEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");

function isValidFeedback(value: Feedback): boolean {
  return (
    Number.isSafeInteger(value.timestampMs) &&
    value.timestampMs > 0 &&
    typeof value.emoji === "string" &&
    (value.emoji === "" || (value.emoji.length <= 64 && feedbackEmoji.test(value.emoji)))
  );
}

export async function updateFeedbackTarget(
  params: FeedbackTarget & Feedback & { actor?: string },
): Promise<{ previousEmoji: string; emoji: string; memberLabel?: string } | undefined> {
  if (!isValidFeedback(params)) {
    return undefined;
  }
  try {
    const target = openFeedbackTarget(params);
    if (!target) {
      return undefined;
    }
    const { store, digest } = target;
    const { emoji, timestampMs } = params;
    if (Boolean(isJidGroup(params.remoteJid)) !== Boolean(params.actor)) {
      return undefined;
    }
    const member = params.actor
      ? createHash("sha256")
          .update(JSON.stringify([digest, params.actor]))
          .digest("hex")
      : undefined;
    let observed = await store.observe(digest);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = observed.value;
      if (!current) {
        return undefined;
      }
      const members = current !== true && "members" in current ? { ...current.members } : {};
      const previous = member
        ? members[member]
        : current !== true && "emoji" in current
          ? current
          : undefined;
      if (previous && (!isValidFeedback(previous) || previous.timestampMs >= timestampMs)) {
        return undefined;
      }
      const next = { emoji, timestampMs };
      if (member) {
        delete members[member];
        const keys = Object.keys(members);
        if (keys.length >= MAX_REACTORS_PER_MESSAGE && keys[0]) {
          delete members[keys[0]];
        }
        members[member] = next;
      }
      const result = await store.compareAndApply(digest, observed.comparison, {
        operation: "update",
        action: "set",
        value: member ? { members } : next,
      });
      if (result.status === "conflict") {
        observed = result.current;
        continue;
      }
      const previousEmoji = previous?.emoji ?? "";
      return result.status === "applied" && previousEmoji !== emoji
        ? { previousEmoji, emoji, ...(member ? { memberLabel: member.slice(0, 12) } : {}) }
        : undefined;
    }
  } catch (error) {
    reportFeedbackError(error);
  }
  return undefined;
}

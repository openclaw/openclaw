import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveGlobalDedupeCache } from "../../infra/dedupe.js";
import { recordCommittedChannelSource } from "../../plugin-sdk/channel-replay-guard.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import type { MsgContext } from "../templating.js";

const DEFAULT_INBOUND_DEDUPE_TTL_MS = 20 * 60_000;
const DEFAULT_INBOUND_DEDUPE_MAX = 5000;

const INBOUND_DEDUPE_CACHE_KEY = Symbol.for("openclaw.inboundDedupeCache");
const INBOUND_DEDUPE_INFLIGHT_KEY = Symbol.for("openclaw.inboundDedupeClaims");

const inboundDedupeCache = resolveGlobalDedupeCache(INBOUND_DEDUPE_CACHE_KEY, {
  ttlMs: DEFAULT_INBOUND_DEDUPE_TTL_MS,
  maxSize: DEFAULT_INBOUND_DEDUPE_MAX,
});
const inboundDedupeInFlight = resolveGlobalSingleton(
  INBOUND_DEDUPE_INFLIGHT_KEY,
  () => new Map<string, object>(),
);

type InboundDedupeClaimResult =
  | { status: "invalid" | "duplicate" | "inflight"; commit?: never; release?: never }
  | { status: "claimed"; commit: () => void; release: () => void };

function resolveInboundDedupeSessionScope(ctx: MsgContext): string {
  const commandTarget = resolveCommandTurnTargetSessionKey(ctx);
  if (commandTarget) {
    return commandTarget;
  }
  const sessionKey = normalizeOptionalString(ctx.SessionKey) || "";
  const parsed = parseAgentSessionKey(sessionKey);
  return parsed ? `agent:${parsed.agentId}` : sessionKey;
}

function buildInboundDedupeKey(ctx: MsgContext): string | null {
  const provider =
    normalizeOptionalLowercaseString(ctx.OriginatingChannel ?? ctx.Provider ?? ctx.Surface) || "";
  const messageId = normalizeOptionalString(ctx.MessageSid);
  if (!provider || !messageId) {
    return null;
  }
  const peerId = ctx.OriginatingTo ?? ctx.To ?? ctx.From ?? ctx.SessionKey;
  if (!peerId) {
    return null;
  }
  const sessionScope = resolveInboundDedupeSessionScope(ctx);
  const accountId = normalizeOptionalString(ctx.AccountId) ?? "";
  const routeKey = channelRouteDedupeKey({
    channel: provider,
    to: peerId,
    accountId,
    threadId: ctx.MessageThreadId,
  });
  return JSON.stringify([sessionScope, routeKey, messageId]);
}

export function claimInboundDedupe(
  ctx: MsgContext,
  opts?: { reclaimPendingInput?: () => boolean; sourceSignal?: AbortSignal },
): InboundDedupeClaimResult {
  const key = buildInboundDedupeKey(ctx);
  if (!key) {
    return { status: "invalid" };
  }
  const duplicate = inboundDedupeCache.peek(key);
  if (inboundDedupeInFlight.has(key)) {
    return { status: duplicate ? "duplicate" : "inflight" };
  }
  const recovered = opts?.reclaimPendingInput?.() === true;
  if (duplicate) {
    if (!recovered) {
      return { status: "duplicate" };
    }
    inboundDedupeCache.delete(key);
  }
  const owner = {};
  inboundDedupeInFlight.set(key, owner);
  return {
    status: "claimed",
    commit: () => {
      if (inboundDedupeInFlight.get(key) === owner) {
        inboundDedupeCache.check(key, undefined, owner);
        if (opts?.sourceSignal) {
          recordCommittedChannelSource(opts.sourceSignal);
        }
        inboundDedupeInFlight.delete(key);
      }
    },
    release: () => {
      if (inboundDedupeInFlight.get(key) === owner) {
        inboundDedupeInFlight.delete(key);
      }
      inboundDedupeCache.delete(key, owner);
    },
  };
}

export function resetInboundDedupe(): void {
  inboundDedupeCache.clear();
  inboundDedupeInFlight.clear();
}

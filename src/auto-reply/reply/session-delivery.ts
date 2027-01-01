import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "../../config/sessions.js";
import type { SessionDeliveryState } from "../../config/sessions/types.js";
import { buildAgentMainSessionKey, classifySessionKeyShape } from "../../routing/session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import {
  deliveryContextKey,
  normalizeSessionDeliveryState,
} from "../../utils/delivery-context.shared.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import type { MsgContext } from "../templating.js";

type LegacyMainDeliveryRetirement = {
  key: string;
  entry: SessionEntry;
};

function resolveSessionKeyChannelHint(sessionKey?: string): string | undefined {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.rest) {
    return undefined;
  }
  const head = normalizeOptionalLowercaseString(parsed.rest.split(":")[0]);
  if (!head || head === "main" || head === "cron" || head === "subagent" || head === "acp") {
    return undefined;
  }
  return normalizeMessageChannel(head);
}

function isMainSessionKey(sessionKey?: string): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  return normalizeLowercaseStringOrEmpty(parsed?.rest ?? sessionKey) === "main";
}

const DIRECT_SESSION_MARKERS = new Set(["direct", "dm"]);
const THREAD_SESSION_MARKERS = new Set(["thread", "topic"]);

function hasStrictDirectSessionTail(parts: string[], markerIndex: number): boolean {
  if (!normalizeOptionalString(parts[markerIndex + 1])) {
    return false;
  }
  const tail = parts.slice(markerIndex + 2);
  return (
    tail.length === 0 ||
    (tail.length === 2 &&
      THREAD_SESSION_MARKERS.has(tail[0] ?? "") &&
      Boolean(normalizeOptionalString(tail[1])))
  );
}

function isDirectSessionKey(sessionKey?: string): boolean {
  const raw = normalizeLowercaseStringOrEmpty(sessionKey);
  const parts = (parseAgentSessionKey(raw)?.rest ?? raw).split(":").filter(Boolean);
  const markerIndex = parts.slice(0, 3).findIndex((part) => DIRECT_SESSION_MARKERS.has(part));
  if (markerIndex < 0) {
    return false;
  }
  if (markerIndex > 0) {
    const channel = normalizeMessageChannel(parts[0]);
    if (!channel || !isDeliverableMessageChannel(channel)) {
      return false;
    }
  }
  return (
    (markerIndex !== 2 || Boolean(normalizeOptionalString(parts[1]))) &&
    hasStrictDirectSessionTail(parts, markerIndex)
  );
}

function isExternalRoutingChannel(channel?: string): channel is string {
  return Boolean(
    channel && channel !== INTERNAL_MESSAGE_CHANNEL && isDeliverableMessageChannel(channel),
  );
}

export function resolveSessionDeliveryRoute(params: {
  originatingChannelRaw?: string;
  originatingToRaw?: string;
  toRaw?: string;
  persistedLastTo?: string;
  persistedLastChannel?: string;
  sessionKey?: string;
  isInterSession?: boolean;
}): { channel: string | undefined; to: string | undefined } {
  const originatingChannel = normalizeMessageChannel(params.originatingChannelRaw);
  const persistedChannel = normalizeMessageChannel(params.persistedLastChannel);
  const sessionKeyChannelHint = resolveSessionKeyChannelHint(params.sessionKey);
  const establishedExternalChannel = isExternalRoutingChannel(persistedChannel)
    ? persistedChannel
    : isExternalRoutingChannel(sessionKeyChannelHint)
      ? sessionKeyChannelHint
      : undefined;

  if (
    originatingChannel === INTERNAL_MESSAGE_CHANNEL &&
    !establishedExternalChannel &&
    (isMainSessionKey(params.sessionKey) || isDirectSessionKey(params.sessionKey))
  ) {
    return {
      channel: params.originatingChannelRaw,
      to: params.originatingToRaw || params.toRaw,
    };
  }

  const preserveExternalRoute = Boolean(
    establishedExternalChannel &&
    (params.isInterSession || !isExternalRoutingChannel(originatingChannel)),
  );
  const turnTo = params.originatingToRaw || params.toRaw;
  const turnToIsSessionKey =
    turnTo === params.sessionKey || classifySessionKeyShape(turnTo) === "agent";
  const turnOwnsTarget =
    !preserveExternalRoute ||
    (!params.isInterSession &&
      (originatingChannel !== INTERNAL_MESSAGE_CHANNEL || !turnToIsSessionKey));
  const channel = preserveExternalRoute
    ? params.isInterSession
      ? (persistedChannel ?? establishedExternalChannel)
      : establishedExternalChannel
    : params.originatingChannelRaw || params.persistedLastChannel;
  const to =
    (preserveExternalRoute && params.persistedLastTo) ||
    (turnOwnsTarget ? turnTo : undefined) ||
    params.persistedLastTo;
  return { channel, to };
}

function isSessionKeyExternalTarget(channel?: string, to?: string): boolean {
  return (
    isExternalRoutingChannel(normalizeMessageChannel(channel)) &&
    classifySessionKeyShape(to) === "agent"
  );
}

export function dropSessionKeyDeliveryTarget(
  delivery?: SessionDeliveryState,
): SessionDeliveryState | undefined {
  if (delivery?.kind !== "external") {
    return delivery;
  }
  const { context, origin } = delivery;
  const badContext = isSessionKeyExternalTarget(context.channel, context.to);
  const badOrigin = isSessionKeyExternalTarget(origin.provider, origin.to);
  return badContext || badOrigin
    ? normalizeSessionDeliveryState({
        route: badContext ? undefined : delivery.route,
        context: badContext ? { ...context, to: undefined, threadId: undefined } : context,
        origin: badOrigin ? { ...origin, to: undefined, threadId: undefined } : origin,
      })
    : delivery;
}

export function resolveSessionInputDeliveryKey(ctx: MsgContext): string | undefined {
  const delivery = normalizeSessionDeliveryState({
    context: {
      channel: ctx.OriginatingChannel as string | undefined,
      to: ctx.OriginatingTo || ctx.To,
      accountId: ctx.AccountId,
      threadId: ctx.MessageThreadId,
    },
  });
  return delivery.kind === "external" ? deliveryContextKey(delivery.context) : undefined;
}

export function maybeRetireLegacyMainDeliveryRoute(params: {
  sessionCfg: { dmScope?: string } | undefined;
  sessionKey: string;
  legacyMain?: SessionEntry;
  agentId: string;
  mainKey: string;
  isGroup: boolean;
  inputDeliveryKey?: string;
}): LegacyMainDeliveryRetirement | undefined {
  const dmScope = params.sessionCfg?.dmScope ?? "main";
  if (dmScope === "main" || params.isGroup || !params.inputDeliveryKey) {
    return undefined;
  }
  const canonicalMainSessionKey = buildAgentMainSessionKey({
    agentId: params.agentId,
    mainKey: params.mainKey,
  });
  if (params.sessionKey === canonicalMainSessionKey) {
    return undefined;
  }
  const legacyMain = params.legacyMain;
  if (legacyMain?.delivery?.kind !== "external") {
    return undefined;
  }
  const legacyRouteKey = deliveryContextKey(deliveryContextFromSession(legacyMain));
  if (params.inputDeliveryKey !== legacyRouteKey) {
    return undefined;
  }
  return {
    key: canonicalMainSessionKey,
    entry: {
      ...legacyMain,
      delivery: { kind: "none" },
    },
  };
}

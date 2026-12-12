import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ChannelRouteRef } from "../../plugin-sdk/channel-route.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
  sessionDeliveryRoute,
} from "../../utils/delivery-context.read.js";
import {
  deliveryContextFromChannelRoute,
  deliveryContextKey,
  mergeDeliveryContext,
  normalizeDeliveryContext,
  normalizeSessionDeliveryState,
} from "../../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
} from "../../utils/message-channel-constants.js";
import { buildGroupDisplayName } from "./group-display.js";
import type { GroupKeyResolution, SessionEntry, SessionOrigin } from "./types.js";

type SessionMetaSource = Pick<
  SessionEntry,
  "delivery" | "displayName" | "label" | "subject" | "topicName" | "groupChannel" | "space"
>;

export type PreparedSessionMetaPatch = {
  /** Undefined for internal turns; an empty declaration clears the previous client. */
  clientCapabilities?: string[];
  group: {
    resolution: GroupKeyResolution;
    nextSubject: string | undefined;
    openingTitle?: string;
    nextGroupChannel: string | undefined;
    topicName: string | undefined;
    space: string | undefined;
  } | null;
  origin: SessionOrigin | undefined;
  internalTurn: boolean;
  clearAvatar: boolean;
  privateTelegramTopicName?: string;
};

export function isRouteIdentityOriginLabel(
  label: string | undefined,
  from: string | undefined,
): boolean {
  const normalizedLabel = normalizeOptionalString(label);
  const normalizedFrom = normalizeOptionalString(from);
  if (!normalizedLabel || !normalizedFrom) {
    return false;
  }
  const routeIdentityTail = normalizedFrom.split(":").at(-1);
  const routeIdentityTailIsOpaque =
    routeIdentityTail != null &&
    (routeIdentityTail.includes("@") || /^[+]?[\d\s().-]+$/.test(routeIdentityTail));
  return (
    normalizedLabel === normalizedFrom ||
    (routeIdentityTailIsOpaque && normalizedLabel === routeIdentityTail)
  );
}

function hasExternalOriginChange(
  existing: SessionOrigin | undefined,
  next: SessionOrigin | undefined,
): boolean {
  const nextProvider = next?.provider;
  return (
    nextProvider != null &&
    nextProvider !== INTERNAL_MESSAGE_CHANNEL &&
    !isInternalNonDeliveryChannel(nextProvider) &&
    (!existing ||
      (existing.provider != null && nextProvider !== existing.provider) ||
      (existing.surface != null && next?.surface != null && next.surface !== existing.surface) ||
      (existing.accountId != null &&
        next?.accountId != null &&
        next.accountId !== existing.accountId))
  );
}

export const mergeSessionOrigin = (
  existing: SessionOrigin | undefined,
  next: SessionOrigin | undefined,
): SessionOrigin | undefined => {
  if (!existing && !next) {
    return undefined;
  }
  const merged: SessionOrigin = existing ? { ...existing } : {};
  // A provider/surface/account change is a fresh channel identity (e.g. a dmScope:"main" session
  // moving Slack -> Telegram, or between Slack accounts). Channel-keyed fields belong to the prior
  // channel; drop them so an inbound that omits them does not keep reactions, native threading, and
  // status reads pointed at the previous channel.
  if (existing != null && hasExternalOriginChange(existing, next)) {
    delete merged.nativeChannelId;
    delete merged.nativeDirectUserId;
    delete merged.avatar;
    delete merged.accountId;
    delete merged.threadId;
  }
  // Native portraits cannot follow another peer into a shared main session.
  if (
    existing &&
    next &&
    ((next.from != null && existing.from != null && next.from !== existing.from) ||
      (next.chatType != null && existing.chatType != null && next.chatType !== existing.chatType) ||
      (next.nativeDirectUserId != null &&
        existing.nativeDirectUserId != null &&
        next.nativeDirectUserId !== existing.nativeDirectUserId))
  ) {
    delete merged.avatar;
  }
  const preservesDirectHumanLabel =
    existing != null &&
    next != null &&
    !hasExternalOriginChange(existing, next) &&
    existing.chatType === "direct" &&
    next.chatType === "direct" &&
    existing.from != null &&
    next.from != null &&
    existing.from === next.from &&
    (existing.nativeDirectUserId == null ||
      next.nativeDirectUserId == null ||
      existing.nativeDirectUserId === next.nativeDirectUserId) &&
    String(existing.threadId ?? "") === String(next.threadId ?? "") &&
    normalizeOptionalString(existing.label) !== undefined &&
    !isRouteIdentityOriginLabel(existing.label, existing.from) &&
    isRouteIdentityOriginLabel(next.label, next.from);
  const mergeField = <K extends keyof SessionOrigin>(field: K, value: SessionOrigin[K]) => {
    if (value) {
      merged[field] = value;
    }
  };
  for (const field of [
    "label",
    "provider",
    "surface",
    "chatType",
    "from",
    "to",
    "nativeChannelId",
    "nativeDirectUserId",
    "avatar",
    "accountId",
  ] as const) {
    if (field === "label" && preservesDirectHumanLabel) {
      continue;
    }
    mergeField(field, next?.[field]);
  }
  if (next?.threadId != null && next.threadId !== "") {
    merged.threadId = next.threadId;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
};

function projectGroupSessionPatch(
  group: PreparedSessionMetaPatch["group"],
  existing: SessionMetaSource | undefined,
  sessionKey: string,
): Partial<SessionEntry> | null {
  if (!group) {
    return null;
  }
  const { resolution, nextSubject, nextGroupChannel, topicName, space } = group;
  const patch: Partial<SessionEntry> = {
    chatType: resolution.chatType ?? "group",
    groupId: resolution.id,
  };
  if (nextSubject) {
    patch.subject = nextSubject;
    // These fields are alternate presentations of the same chat. Clear the stale channel title
    // when ingress now owns a human subject, or an old opaque route id will keep winning in UI.
    patch.groupChannel = undefined;
  }
  if (nextGroupChannel) {
    patch.groupChannel = nextGroupChannel;
    patch.subject = undefined;
  }
  if (space) {
    patch.space = space;
  }
  if (topicName) {
    patch.topicName = topicName;
  }

  if (resolution.channel === "x") {
    // The root is the thread subject. Only an opening request initializes its separate name.
    if (!existing?.label && !existing?.displayName && group.openingTitle) {
      patch.displayName = group.openingTitle;
    }
    // A previously missing root can arrive later. Refresh only the exact old compact token;
    // otherwise replacing its source subject would make it look like a saved name.
    if (
      !existing?.subject ||
      !nextSubject ||
      nextSubject === existing.subject ||
      existing.displayName !==
        buildGroupDisplayName({ ...existing, provider: resolution.channel, key: sessionKey })
    ) {
      return patch;
    }
  }

  const displayName = buildGroupDisplayName({
    provider: resolution.channel,
    subject: nextSubject ?? (nextGroupChannel ? undefined : existing?.subject),
    topicName: topicName ?? existing?.topicName,
    groupChannel: nextGroupChannel ?? (nextSubject ? undefined : existing?.groupChannel),
    space: space ?? existing?.space,
    id: resolution.id,
    key: sessionKey,
  });
  if (displayName) {
    patch.displayName = displayName;
  }

  return patch;
}

export function projectSessionMetaPatch(params: {
  prepared: PreparedSessionMetaPatch;
  sessionKey: string;
  existing?: SessionMetaSource;
  preserveExistingDeliveryRoute?: boolean;
}): Partial<SessionEntry> | null {
  const { origin, internalTurn } = params.prepared;
  const groupPatch = projectGroupSessionPatch(
    params.prepared.group,
    params.existing,
    params.sessionKey,
  );
  const clientCapabilities = params.prepared.clientCapabilities;
  const clientPatch = clientCapabilities !== undefined ? { clientCapabilities } : null;
  if (!groupPatch && !origin) {
    return clientPatch;
  }
  const existingOrigin = sessionDeliveryOrigin(params.existing);
  const nextProvider = origin?.provider;
  const nextOwnsExternalRoute = Boolean(
    nextProvider &&
    nextProvider !== INTERNAL_MESSAGE_CHANNEL &&
    !isInternalNonDeliveryChannel(nextProvider),
  );
  if (existingOrigin && internalTurn) {
    const existingContext = normalizeDeliveryContext({
      channel: existingOrigin.provider,
      to: existingOrigin.to,
      accountId: existingOrigin.accountId,
      threadId: existingOrigin.threadId,
    });
    const nextContext = mergeDeliveryContext(
      {
        channel: nextProvider,
        to: origin?.to,
        accountId: origin?.accountId,
        threadId: origin?.threadId,
      },
      existingContext,
    );
    // Internal callers describe their own direct turn, not the bound channel conversation.
    // Preserve that identity unless the caller supplies a different external delivery route.
    if (
      !nextOwnsExternalRoute ||
      (existingContext && deliveryContextKey(nextContext) === deliveryContextKey(existingContext))
    ) {
      return clientPatch;
    }
  }

  const patch: Partial<SessionEntry> = {
    ...groupPatch,
    ...clientPatch,
  };
  if (params.prepared.privateTelegramTopicName) {
    // Use the same canonical topicName consumed by native group-topic display.
    patch.topicName = params.prepared.privateTelegramTopicName;
  }
  const existingTelegramTopicName = normalizeOptionalString(params.existing?.topicName);
  const keepExistingTelegramTopicOriginLabel =
    origin?.threadId != null &&
    !params.prepared.privateTelegramTopicName &&
    existingTelegramTopicName !== undefined &&
    existingOrigin?.provider === "telegram" &&
    existingOrigin.chatType === "direct" &&
    origin?.provider === "telegram" &&
    origin.chatType === "direct" &&
    normalizeOptionalString(existingOrigin.accountId) !== undefined &&
    existingOrigin.accountId === origin.accountId &&
    normalizeOptionalString(existingOrigin.from) !== undefined &&
    normalizeOptionalString(existingOrigin.from) === normalizeOptionalString(origin.from) &&
    normalizeOptionalString(existingOrigin.to) !== undefined &&
    normalizeOptionalString(existingOrigin.to) === normalizeOptionalString(origin.to) &&
    String(existingOrigin.threadId ?? "") === String(origin?.threadId) &&
    normalizeOptionalString(existingOrigin.label) === existingTelegramTopicName;
  const mergedOrigin = mergeSessionOrigin(
    existingOrigin,
    keepExistingTelegramTopicOriginLabel && origin ? { ...origin, label: undefined } : origin,
  );

  if (origin && mergedOrigin && params.prepared.clearAvatar) {
    delete mergedOrigin.avatar;
  }
  if (mergedOrigin) {
    if (!patch.chatType && mergedOrigin.chatType) {
      patch.chatType = mergedOrigin.chatType;
    }
    const existingRoute = sessionDeliveryRoute(params.existing);
    const existingRouteAccountId =
      existingRoute?.accountId ?? deliveryContextFromSession(params.existing)?.accountId;
    const freshRouteOwnsNextProvider =
      params.preserveExistingDeliveryRoute === true &&
      nextProvider != null &&
      existingRoute?.channel === nextProvider &&
      (origin?.accountId == null || existingRouteAccountId === origin.accountId);
    const deliveryIdentityChanged =
      Boolean(nextProvider) &&
      !freshRouteOwnsNextProvider &&
      hasExternalOriginChange(existingOrigin, origin);
    patch.delivery = normalizeSessionDeliveryState({
      route: deliveryIdentityChanged ? undefined : sessionDeliveryRoute(params.existing),
      context: deliveryIdentityChanged
        ? {
            channel: mergedOrigin.provider,
            to: mergedOrigin.to,
            accountId: mergedOrigin.accountId,
            threadId: mergedOrigin.threadId,
          }
        : deliveryContextFromSession(params.existing),
      origin: mergedOrigin,
    });
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

function withoutThread<T extends { threadId?: string | number }>(identity?: T): T | undefined {
  if (!identity || identity.threadId == null) {
    return identity;
  }
  const next: T = { ...identity };
  delete next.threadId;
  return next;
}

export function projectLastRoutePatch(params: {
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
  route?: ChannelRouteRef;
  deliveryContext?: DeliveryContext;
  existing: SessionEntry | undefined;
  sessionKey: string;
  metadata?: PreparedSessionMetaPatch;
}): Partial<SessionEntry> {
  const { channel, to, accountId, threadId, existing } = params;
  const explicitContext = normalizeDeliveryContext(params.deliveryContext);
  const inlineContext = normalizeDeliveryContext({
    channel,
    to,
    accountId,
    threadId,
  });
  const routeContext = deliveryContextFromChannelRoute(params.route);
  const mergedInput = mergeDeliveryContext(
    routeContext,
    mergeDeliveryContext(explicitContext, inlineContext),
  );
  const explicitDeliveryContext = params.deliveryContext;
  const explicitThreadFromDeliveryContext =
    explicitDeliveryContext != null && Object.hasOwn(explicitDeliveryContext, "threadId")
      ? explicitDeliveryContext.threadId
      : undefined;
  const explicitThreadValue =
    explicitThreadFromDeliveryContext ??
    (threadId != null && threadId !== "" ? threadId : undefined);
  const explicitRouteProvided = Boolean(
    routeContext?.channel ||
    routeContext?.to ||
    explicitContext?.channel ||
    explicitContext?.to ||
    inlineContext?.channel ||
    inlineContext?.to,
  );
  const clearThreadFromFallback = explicitRouteProvided && explicitThreadValue == null;
  const fallbackContext = clearThreadFromFallback
    ? withoutThread(deliveryContextFromSession(existing))
    : deliveryContextFromSession(existing);
  const existingOrigin = sessionDeliveryOrigin(existing);
  // Explicit thread absence owns both fallbacks, so origin cannot restore a stale thread.
  const fallbackOrigin = clearThreadFromFallback ? withoutThread(existingOrigin) : existingOrigin;
  const delivery = normalizeSessionDeliveryState({
    route: params.route,
    context: mergeDeliveryContext(mergedInput, fallbackContext),
    origin: fallbackOrigin,
  });
  const nextEntry = { ...existing, delivery };
  const metaPatch = params.metadata
    ? projectSessionMetaPatch({
        prepared: params.metadata,
        sessionKey: params.sessionKey,
        existing: nextEntry,
        preserveExistingDeliveryRoute: routeContext != null,
      })
    : null;
  const basePatch: Partial<SessionEntry> = { delivery };
  return metaPatch ? { ...basePatch, ...metaPatch } : basePatch;
}

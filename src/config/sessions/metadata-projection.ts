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
import {
  deliveryThreadTitleRoute,
  deliveryWithoutMirroredTitle,
  mayHavePrivateThreadTitle,
  sessionThreadTitleRoute,
} from "./thread-title.js";
import type {
  GroupKeyResolution,
  InternalSessionEntry,
  SessionEntry,
  SessionOrigin,
} from "./types.js";

type SessionMetaSource = Pick<
  InternalSessionEntry,
  | "chatType"
  | "otherThreadTitles"
  | "delivery"
  | "displayName"
  | "label"
  | "subject"
  | "topicName"
  | "topicNameSource"
  | "topicNameRoute"
  | "groupChannel"
  | "space"
>;

export type PreparedSessionMetaPatch = {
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
  privateThreadTitle?: {
    name?: string;
    source?: SessionEntry["topicNameSource"] | "created";
    route?: string;
    matchExisting?: boolean;
  };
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
  if (existing != null && hasExternalOriginChange(existing, next)) {
    delete merged.nativeChannelId;
    delete merged.nativeDirectUserId;
    delete merged.avatar;
    delete merged.accountId;
    delete merged.threadId;
  }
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
    patch.topicNameSource = undefined;
    patch.topicNameRoute = undefined;
  }

  if (resolution.channel === "x") {
    if (!existing?.label && !existing?.displayName && group.openingTitle) {
      patch.displayName = group.openingTitle;
    }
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

export function projectThreadTitle(
  existing: SessionMetaSource | undefined,
  owner: string | undefined,
  route: string | undefined,
  next: NonNullable<InternalSessionEntry["otherThreadTitles"]>[string] | undefined,
): Partial<InternalSessionEntry> {
  const patch: Partial<InternalSessionEntry> = {
    ...(existing?.topicName && existing.displayName === existing.topicName
      ? { displayName: next?.topicName }
      : {}),
    topicName: next?.topicName,
    topicNameRoute: next ? (route ?? null) : undefined,
    topicNameSource: next?.topicNameSource,
  };
  if (owner !== route && (owner || existing?.otherThreadTitles || existing?.topicName)) {
    const other = { ...existing?.otherThreadTitles };
    if (existing?.topicName) {
      other[owner ?? "unattributed"] = {
        topicName: existing.topicName,
        topicNameSource: existing.topicNameSource,
      };
    } else if (owner) {
      other[owner] ??= null;
    }
    if (route) {
      delete other[route];
    }
    patch.otherThreadTitles = Object.keys(other).length ? other : undefined;
  }
  return patch;
}

export function projectSessionDeliveryChange(
  existing: SessionMetaSource | undefined,
  delivery: SessionEntry["delivery"],
  freshLabel?: string,
): Partial<InternalSessionEntry> & Pick<SessionEntry, "delivery"> {
  if (!existing) {
    return { delivery };
  }
  if (!mayHavePrivateThreadTitle(existing)) {
    return { delivery };
  }
  const owner = sessionThreadTitleRoute(existing);
  if (!owner && !existing.topicName && !existing.otherThreadTitles) {
    return { delivery };
  }
  const route = deliveryThreadTitleRoute(delivery);
  if (owner === route) {
    return { delivery };
  }
  const nextDelivery = freshLabel
    ? delivery
    : deliveryWithoutMirroredTitle({
        delivery,
        topicName: existing.topicName,
        topicNameRoute: existing.topicNameRoute,
      });
  const saved = route ? existing.otherThreadTitles?.[route] : undefined;
  if (existing.topicName && !owner && saved === undefined) {
    return {
      delivery: nextDelivery,
      topicNameRoute: null,
      ...(existing.displayName === existing.topicName ? { displayName: undefined } : {}),
    };
  }
  return {
    delivery: nextDelivery,
    ...projectThreadTitle(existing, owner, route, saved),
  };
}

export function projectSessionMetaPatch(params: {
  prepared: PreparedSessionMetaPatch;
  sessionKey: string;
  existing?: SessionMetaSource;
  preserveExistingDeliveryRoute?: boolean;
}): Partial<InternalSessionEntry> | null {
  const { origin, internalTurn } = params.prepared;
  const groupPatch = projectGroupSessionPatch(
    params.prepared.group,
    params.existing,
    params.sessionKey,
  );
  const clientCapabilities = params.prepared.clientCapabilities;
  const clientPatch = clientCapabilities !== undefined ? { clientCapabilities } : null;
  const title = params.prepared.privateThreadTitle;
  let metadataPatch: Partial<InternalSessionEntry> | null = clientPatch;
  let sourceDelivery = params.existing?.delivery;
  // A shared session can move between private threads without changing providers
  // or accounts. Leaving its old route in place would restore that title on the next turn.
  const privateThreadChanged =
    !internalTurn &&
    title?.route != null &&
    title.route !== deliveryThreadTitleRoute(sourceDelivery);
  if (title && !internalTurn) {
    const existing = params.existing;
    const titleOwner = sessionThreadTitleRoute(existing);
    const stored = title.route ? existing?.otherThreadTitles?.[title.route] : undefined;
    const ownsTitle = stored === undefined && titleOwner === title.route;
    const prior = ownsTitle ? existing : stored;
    const replacement =
      title.name &&
      (!prior?.topicName ||
        title.source === "explicit" ||
        (title.source === undefined && prior.topicNameSource !== "explicit"))
        ? {
            topicName: title.name,
            topicNameSource:
              title.source === "created"
                ? ("explicit" as const)
                : (title.source ??
                  (prior?.topicName === title.name ? prior?.topicNameSource : undefined)),
          }
        : undefined;
    // A legacy name can have no owner even after delivery is known. An explicit
    // rename for that delivery can replace it without inheriting its provenance.
    const confirmedRename =
      title.source === "explicit" && replacement !== undefined && !privateThreadChanged;
    if (title.matchExisting && (!title.route || (!ownsTitle && !confirmedRename))) {
      return title.route && stored !== undefined && replacement
        ? {
            ...clientPatch,
            otherThreadTitles: { ...existing?.otherThreadTitles, [title.route]: replacement },
          }
        : clientPatch;
    }
    if (replacement || stored !== undefined || (!ownsTitle && existing?.topicName)) {
      sourceDelivery = deliveryWithoutMirroredTitle(existing);
      metadataPatch = {
        ...clientPatch,
        ...projectThreadTitle(existing, titleOwner, title.route, replacement ?? stored),
      };
    }
  }
  if ((title?.matchExisting && privateThreadChanged) || (!groupPatch && !origin)) {
    return sourceDelivery === params.existing?.delivery
      ? metadataPatch
      : { ...metadataPatch, delivery: sourceDelivery };
  }
  const existingOrigin = sessionDeliveryOrigin({ delivery: sourceDelivery });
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
    if (
      !nextOwnsExternalRoute ||
      (existingContext && deliveryContextKey(nextContext) === deliveryContextKey(existingContext))
    ) {
      return clientPatch;
    }
  }

  const patch: Partial<SessionEntry> = {
    ...groupPatch,
    ...metadataPatch,
  };
  const mergedOrigin = mergeSessionOrigin(existingOrigin, origin);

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
      (privateThreadChanged || hasExternalOriginChange(existingOrigin, origin));
    const delivery = normalizeSessionDeliveryState({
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
    return { ...projectSessionDeliveryChange(params.existing, delivery, origin?.label), ...patch };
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
  const fallbackOrigin = clearThreadFromFallback ? withoutThread(existingOrigin) : existingOrigin;
  const delivery = normalizeSessionDeliveryState({
    route: params.route,
    context: mergeDeliveryContext(mergedInput, fallbackContext),
    origin: fallbackOrigin,
  });
  const basePatch = projectSessionDeliveryChange(existing, delivery);
  const metaPatch = params.metadata
    ? projectSessionMetaPatch({
        prepared: params.metadata,
        sessionKey: params.sessionKey,
        existing: { ...existing, ...basePatch },
        preserveExistingDeliveryRoute: routeContext != null,
      })
    : null;
  return metaPatch ? { ...basePatch, ...metaPatch } : basePatch;
}

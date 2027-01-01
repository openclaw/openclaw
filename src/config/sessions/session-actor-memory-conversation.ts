import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  conversationIdentityFromSessionEntry,
  prepareSessionConversationIdentity,
  isInheritedGroupAddress,
  resolveLinkedConversationTitle,
  type ConversationIdentity,
} from "./conversation-identity.js";
import {
  normalizeStoredConversationRef,
  selectUniqueConversationRows,
  type MappedConversationRow,
} from "./conversation-record-policy.js";
import type { ConversationReadQuery, ConversationRecord } from "./conversation-registry.types.js";
import {
  parseConversationRouteContext,
  type ConversationRouteContext,
} from "./conversation-route-context.js";
import type {
  SessionActorMemoryConversationOwner,
  SessionActorMemoryConversationLink,
  SessionActorMemoryConversationAddress,
  SessionActorMemoryConversationRegistration,
  SessionActorMemoryConversationQuery,
  SessionActorMemoryConversationCommand,
} from "./session-actor-memory-conversation-contract.js";
import type {
  SessionActorMemoryState,
  SessionActorMemoryWindow,
} from "./session-actor-memory-state.js";
import type { SessionActorMemoryStorageContext } from "./session-actor-memory-storage-context.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

function registerIdentities(
  shared: SessionActorMemoryConversationOwner,
  identities: readonly ConversationIdentity[],
  now: number,
  preserveExisting = false,
): void {
  for (const { fallbackLabel, ...identity } of identities) {
    const previous = shared.catalog.get(identity.conversationRef);
    const saved = previous?.identity;
    const previousOwner = saved?.metadata?.threadOwnerId;
    const owner = identity.metadata?.threadOwnerId;
    if (preserveExisting && previous) {
      continue;
    }
    // Keep the same address-only rediscovery policy as the SQLite catalogue.
    const keepImport =
      saved?.metadata?.threadSource === "imported" &&
      !identity.label &&
      (!identity.metadata || (owner && previousOwner === owner && !identity.metadata.threadSource));
    if (keepImport) {
      identity.label = saved.label;
      identity.metadata = saved.metadata;
    }
    if (!identity.label && fallbackLabel) {
      identity.label = fallbackLabel;
    }
    shared.catalog.set(identity.conversationRef, {
      identity: structuredClone(identity),
      firstSeenAt: previous?.firstSeenAt ?? now,
      lastSeenAt: now,
    });
  }
}

export function syncSessionActorMemoryConversations(
  state: SessionActorMemoryState,
  shared: SessionActorMemoryConversationOwner,
  previousEntry?: SessionEntry,
  options: {
    routeContext?: ConversationRouteContext | null;
    observeConversation?: boolean;
    threadOwnerId?: string | null;
  } = {},
): void {
  const { routeContext: observedContext, observeConversation, threadOwnerId } = options;
  const entry = state.hot.entry;
  if (!entry) {
    return;
  }
  if (
    !observeConversation &&
    threadOwnerId === undefined &&
    observedContext === undefined &&
    previousEntry?.sessionId === entry.sessionId &&
    previousEntry.lifecycleRevision === entry.lifecycleRevision &&
    previousEntry.chatType === entry.chatType &&
    isDeepStrictEqual(
      conversationIdentityFromSessionEntry(entry),
      conversationIdentityFromSessionEntry(previousEntry),
    )
  ) {
    return;
  }
  const routeContext =
    observedContext === null
      ? null
      : observedContext === undefined
        ? undefined
        : parseConversationRouteContext(observedContext);
  if (observedContext !== undefined && observedContext !== null && !routeContext) {
    throw new Error("Invalid conversation route context");
  }
  const prepared = prepareSessionConversationIdentity({
    entry,
    previousEntry,
    routeContext,
    threadOwnerId,
  });
  let { identity } = prepared;
  if (!identity) {
    state.primaryConversationRef = undefined;
    return;
  }
  const previousWindow =
    previousEntry && previousEntry.sessionId !== entry.sessionId
      ? state.historicalWindows.get(previousEntry.sessionId)
      : undefined;
  const windows = [state, ...(previousWindow ? [previousWindow] : [])];
  if (routeContext === undefined && threadOwnerId === undefined) {
    const candidate = identity;
    const links: Array<[string, SessionActorMemoryConversationLink]> = [];
    for (const window of windows) {
      for (const link of window.conversationLinks) {
        links.push(link);
      }
    }
    const observed = links
      .filter(([, link]) => link.role === "primary" || link.role === "participant")
      .toSorted((a, b) => b[1].lastSeenAt - a[1].lastSeenAt)
      .map(([ref]) => shared.catalog.get(ref)?.identity)
      .find(
        (value) =>
          value &&
          value.channel === candidate.channel &&
          value.accountId === candidate.accountId &&
          value.kind === candidate.kind &&
          value.deliveryTarget === candidate.deliveryTarget &&
          value.threadId === candidate.threadId,
      );
    if (observed) {
      identity = {
        ...observed,
        ...resolveLinkedConversationTitle(identity, observed, entry.subject),
      };
    }
  }
  const now = entry.updatedAt;
  registerIdentities(shared, [identity], now, prepared.addressOnly);
  const role = isInheritedGroupAddress(entry, identity) ? "related" : "primary";
  const previous = state.conversationLinks.get(identity.conversationRef);
  const inherited = previous ?? previousWindow?.conversationLinks.get(identity.conversationRef);
  const route =
    routeContext === undefined
      ? inherited && {
          routeContext: inherited.routeContext,
          routeContextObserved: inherited.routeContextObserved,
        }
      : { routeContext: routeContext ?? undefined, routeContextObserved: true as const };
  if (role === "primary") {
    for (const [ref, link] of state.conversationLinks) {
      if (ref !== identity.conversationRef && link.role === "primary") {
        state.conversationLinks.set(ref, { ...link, role: "related", lastSeenAt: now });
      }
    }
    state.primaryConversationRef = identity.conversationRef;
  } else if (state.primaryConversationRef === identity.conversationRef) {
    state.primaryConversationRef = undefined;
  }
  state.conversationLinks.set(identity.conversationRef, {
    role,
    firstSeenAt: previous?.role === role ? previous.firstSeenAt : now,
    lastSeenAt: now,
    ...route,
    defaultThreadOwner:
      prepared.defaultThreadOwner ??
      (routeContext === undefined ? inherited?.defaultThreadOwner : undefined),
  });
}

function addressRecord(value: SessionActorMemoryConversationAddress): ConversationRecord {
  const {
    identity: { deliveryTarget, metadata, ...identity },
    firstSeenAt,
    lastSeenAt,
  } = value;
  return {
    ...identity,
    target: deliveryTarget,
    firstSeenAt,
    lastSeenAt,
    ...(typeof metadata?.threadOwnerId === "string"
      ? { threadOwnerId: metadata.threadOwnerId }
      : {}),
    ...(metadata?.threadSource === "imported" ? { importedThread: true } : {}),
  };
}

export function readMemoryPrimaryConversation(context: SessionActorMemoryStorageContext) {
  const ref = context.state.primaryConversationRef;
  const primary = ref && context.conversations.catalog.get(ref);
  return primary ? addressRecord(primary) : undefined;
}

type ConversationReadContext = Pick<
  SessionActorMemoryStorageContext,
  "conversations" | "entries" | "get"
>;

export function selectSessionActorMemoryConversations(
  context: ConversationReadContext,
  query: ConversationReadQuery,
): ConversationRecord[] {
  const channel = normalizeOptionalLowercaseString(query.channel);
  const ref =
    query.conversationRef === undefined
      ? undefined
      : normalizeStoredConversationRef(query.conversationRef);
  const refs =
    query.conversationRefs === undefined
      ? undefined
      : new Set(query.conversationRefs.map(normalizeStoredConversationRef));
  const selection = query.threadAddresses;
  const threads = selection && {
    accountId: selection.accountId,
    ids: new Set(selection.threadIds),
    targets: new Set(selection.targets),
  };
  const records: Array<MappedConversationRow & { updatedAt: number }> = [];
  for (const [conversationRef, address] of context.conversations.catalog) {
    if (
      (channel && address.identity.channel !== channel) ||
      (threads &&
        (address.identity.accountId !== threads.accountId ||
          (!threads.targets.has(address.identity.deliveryTarget) &&
            !threads.targets.has(address.identity.peerId) &&
            (!address.identity.threadId || !threads.ids.has(address.identity.threadId))))) ||
      (query.deliveryAddress &&
        (address.identity.accountId !== query.deliveryAddress.accountId ||
          !query.deliveryAddress.targets.includes(address.identity.deliveryTarget) ||
          address.identity.threadId !== query.deliveryAddress.threadId)) ||
      (ref && conversationRef !== ref) ||
      (refs && !refs.has(conversationRef))
    ) {
      continue;
    }
    if (threads) {
      records.push({ associationIsCurrent: false, updatedAt: 0, record: addressRecord(address) });
      continue;
    }
    let associated = false;
    for (const [sessionKey, state] of context.entries()) {
      const entry = state.hot.entry;
      const windows: SessionActorMemoryWindow[] = [state, ...state.historicalWindows.values()];
      for (const window of windows) {
        const link = window.conversationLinks.get(conversationRef);
        if (!link) {
          continue;
        }
        associated = true;
        const associationIsCurrent = Boolean(
          entry && window.hot.entry?.sessionId === entry.sessionId,
        );
        if (query.deliveryAddress && (!associationIsCurrent || !entry?.chatType)) {
          continue;
        }
        if (
          query.currentSession &&
          (sessionKey !== query.currentSession.sessionKey ||
            window.hot.entry?.sessionId !== query.currentSession.sessionId)
        ) {
          continue;
        }
        if (
          query.primarySession &&
          (!associationIsCurrent ||
            sessionKey !== query.primarySession.sessionKey ||
            entry?.sessionId !== query.primarySession.sessionId ||
            link.role !== "primary" ||
            window.primaryConversationRef !== conversationRef)
        ) {
          continue;
        }
        if (
          query.currentBindingOnly &&
          (!associationIsCurrent ||
            (link.role !== "participant" &&
              (link.role !== "primary" || window.primaryConversationRef !== conversationRef)))
        ) {
          continue;
        }
        records.push({
          associationIsCurrent,
          updatedAt: entry?.updatedAt ?? 0,
          record: {
            ...addressRecord(address),
            firstSeenAt: link.firstSeenAt,
            lastSeenAt: link.lastSeenAt,
            ...(entry ? { sessionId: entry.sessionId, sessionKey, role: link.role } : {}),
            observedFromSession: true,
            ...(associationIsCurrent &&
            (query.deliveryAddress || query.primarySession) &&
            link.defaultThreadOwner &&
            !address.identity.metadata?.threadOwnerId
              ? { threadOwnerId: null }
              : {}),
            ...(link.routeContextObserved ? { routeContextObserved: true as const } : {}),
            ...(link.routeContext ? { routeContext: link.routeContext } : {}),
          },
        });
      }
    }
    if (
      !associated &&
      !query.deliveryAddress &&
      !query.primarySession &&
      !query.currentSession &&
      !query.currentBindingOnly
    ) {
      records.push({ associationIsCurrent: false, updatedAt: 0, record: addressRecord(address) });
    }
  }
  records.sort((a, b) => b.record.lastSeenAt - a.record.lastSeenAt || b.updatedAt - a.updatedAt);
  const selected = query.deliveryAddress
    ? records.map(({ record }) => record)
    : selectUniqueConversationRows(records, {
        conversationRef: (row) => row.record.conversationRef,
        map: (row) => row,
        limit: query.limit,
      });
  for (const record of selected) {
    if (record.sessionKey) {
      context.get(record.sessionKey);
    }
  }
  return selected;
}

export function readSessionActorMemoryConversation(
  context: ConversationReadContext,
  query: Exclude<
    SessionActorMemoryConversationQuery,
    { type: "session.conversation.delivery.read" }
  >,
) {
  if (query.type === "session.conversation.read") {
    return selectSessionActorMemoryConversations(context, query.input);
  }
  const operation =
    "operationId" in query.input
      ? context.conversations.deliveries.get(query.input.operationId.trim())
      : undefined;
  const ref =
    "conversationRef" in query.input ? query.input.conversationRef : operation?.conversationRef;
  return {
    operation: operation && { conversationRef: operation.conversationRef },
    conversation: ref
      ? selectSessionActorMemoryConversations(context, { conversationRef: ref, limit: 1 })[0]
      : undefined,
  };
}

export function writeSessionActorMemoryConversation(
  context: ConversationReadContext &
    Pick<SessionActorMemoryStorageContext, "admit" | "editConversations">,
  command: Extract<
    SessionActorMemoryConversationCommand,
    { type: "session.conversation.register" }
  >,
) {
  const selected: SessionActorMemoryConversationRegistration = {
    kind: "session.conversation.registration",
    identities: command.input.identities,
    eligible: command.input.identities.map(() => true),
  };
  context.admit("commit", selected);
  if (selected.eligible.length !== selected.identities.length) {
    throw new Error("Conversation route owner returned an incomplete eligibility selection");
  }
  const identities = selected.identities.filter((_, index) => selected.eligible[index]);
  if (!identities.length) {
    return undefined;
  }
  const shared = context.editConversations();
  registerIdentities(
    shared,
    identities,
    command.input.discoveredAt,
    command.input.preserveExisting,
  );
  return command.input.query
    ? selectSessionActorMemoryConversations(context, command.input.query)
    : undefined;
}

import { getSafeSessionStorage } from "../../local-storage.ts";
import {
  createUiConversationMatcher,
  resolveStoredUiConversationIdentity,
} from "../sessions/session-key.ts";
import { compareChatQueueOrder, isCapturedInterrupt } from "./chat-queue-order.ts";
import { outboxPayloadMatchesOwner, outboxStorageScope } from "./outbox-store-scope.ts";
import type { ComposerStorageTarget } from "./outbox-store-scope.ts";
import {
  hasStoredComposerDraftInput,
  isOutboxQuotaError,
  MAX_RECOVERY_ROWS,
  parseStoredChatOutboxScope,
  planPendingComposerSessions,
  readProjectedOutboxStore,
  readStoredOutboxStore,
  recoveryRoute,
  recoverySlotSuffix,
  storedChatOutboxScopeKey,
  writeStoredOutboxStore,
  storageTargetForGateway,
  storageTargetForComposer,
  type ChatComposerScope,
  type StoredComposerRecovery,
  type StoredComposerState,
} from "./outbox-store.ts";

export type ChatOutboxRecoveryEntry = StoredComposerRecovery & {
  id: string;
  owner: { gatewayOwner: string; recoveryScope?: string };
  parts?: ChatOutboxRecoveryEntry[];
  remaining?: StoredComposerRecovery["session"];
};
export function chatOutboxRecoveryParts(entry: ChatOutboxRecoveryEntry): ChatOutboxRecoveryEntry[] {
  return entry.parts ?? [entry];
}

function recoveryArchive<T extends StoredComposerRecovery & { id: string }>(entry: T) {
  let id = entry.id;
  let interrupt = false;
  for (;;) {
    const transfer = readTransfer(id);
    if (transfer) {
      id = transfer.sourceId;
    } else if (id.startsWith("legacy-recovery:")) {
      id = id.slice("legacy-recovery:".length);
    } else if (id.startsWith("interrupt:")) {
      interrupt = true;
      id = id.slice("interrupt:".length);
    } else {
      break;
    }
  }
  let slot: string | undefined;
  if (id.startsWith("pending:" + entry.sourceScopeKey + ":")) {
    const suffix = recoverySlotSuffix(entry.session.queue?.[0]);
    if (id.endsWith(suffix)) {
      id = id.slice(0, -suffix.length);
      slot = (interrupt ? "interrupt" : "") + suffix;
    }
  }
  return { entry, id, interrupt, slot };
}

function routeChoices(entry: ChatOutboxRecoveryEntry): ChatOutboxRecoveryEntry[] {
  const { queue, updatedAt, draftRevision } = entry.session;
  if (entry.sourceVersion !== 4 || entry.parts || !queue?.some(isCapturedInterrupt)) {
    return [entry];
  }
  const routes = Map.groupBy(queue, (item) =>
    isCapturedInterrupt(item) ? recoveryRoute(item) : "",
  );
  if (hasStoredComposerDraftInput(entry.session) && !routes.has("")) {
    routes.set("", []);
  }
  if (routes.size < 2) {
    return [entry];
  }
  const bare = { updatedAt, draftRevision };
  return Array.from(routes, ([route, selected]) => ({
    ...entry,
    id: JSON.stringify([entry.id, route]),
    parts: [entry],
    session: { ...(route ? bare : entry.session), queue: selected },
    remaining: {
      ...(route ? entry.session : bare),
      queue: queue.filter((item) => !selected.includes(item)),
    },
  }));
}

type RecoveryHost = ChatComposerScope & { sessionKey?: string };

function groupRecoveryEntries(
  entries: ChatOutboxRecoveryEntry[],
  state: RecoveryHost,
  store: StoredComposerState,
  occupied?: ReadonlySet<string>,
): ChatOutboxRecoveryEntry[] {
  const matches = createUiConversationMatcher(state, state.sessionKey);
  const groups = Map.groupBy(entries.map(recoveryArchive), (row) => {
    const { entry, id, interrupt } = row;
    const { session, sourceScopeKey } = entry;
    if (entry.sourceVersion !== 4) {
      return entry;
    }
    if (interrupt || session.queue?.some(isCapturedInterrupt)) {
      const { queue } = session;
      const source = parseStoredChatOutboxScope(sourceScopeKey);
      if (
        !source ||
        !queue?.length ||
        !queue.every(
          (item) =>
            !isCapturedInterrupt(item) ||
            matches(item.routingSessionKey ?? source.sessionKey, item.agentId ?? source.agentId),
        )
      ) {
        return entry;
      }
      const scope = resolveStoredUiConversationIdentity(
        state,
        source.sessionKey,
        source.agentId ?? queue[0]?.agentId,
      );
      const key = storedChatOutboxScopeKey(scope);
      const target = store.sessions[key];
      if (
        occupied?.has(key) ||
        (target && (hasStoredComposerDraftInput(target) || target.queue?.length))
      ) {
        return entry;
      }
      if (hasStoredComposerDraftInput(session) || !queue.every(isCapturedInterrupt)) {
        if (new Set(queue.filter(isCapturedInterrupt).map(recoveryRoute)).size === 1) {
          row.entry = { ...entry, parts: [entry] };
        }
        return entry;
      }
    }
    return JSON.stringify([id, sourceScopeKey, session.updatedAt]);
  });
  return [...groups.values()].flatMap((rows) => {
    const parts = rows.map((row) => row.entry);
    if (parts.length < 2) {
      return state.sessionKey ? routeChoices(parts[0]!) : parts;
    }
    const drafts = parts.filter((row) => hasStoredComposerDraftInput(row.session));
    const ordinary = rows.filter((row) => !row.interrupt);
    const revisions = parts.flatMap(({ session }) => session.draftRevision ?? []);
    const queue = parts.flatMap((row) => row.session.queue ?? []);
    if (
      (rows[0]?.slot
        ? new Set(rows.map((row) => row.slot).filter(Boolean)).size !== rows.length
        : ordinary.length !== 1) ||
      new Set(revisions).size > 1 ||
      drafts.length > 1 ||
      new Set(queue.filter(isCapturedInterrupt).map(recoveryRoute)).size > 1 ||
      new Set(queue.map((item) => item.id)).size !== queue.length
    ) {
      return parts;
    }
    const original = drafts[0] ?? ordinary[0]?.entry ?? parts[0]!;
    return Object.assign({}, original, {
      parts,
      session: { ...original.session, queue: queue.toSorted(compareChatQueueOrder) },
    });
  });
}

export const TRANSFER_PREFIX = "transfer:";
export function readTransfer(id: string): { account: string; sourceId: string } | undefined {
  if (!id.startsWith(TRANSFER_PREFIX)) {
    return undefined;
  }
  const value: unknown = JSON.parse(id.slice(TRANSFER_PREFIX.length));
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "string" ||
    !value[0] ||
    typeof value[1] !== "string" ||
    !value[1]
  ) {
    throw new Error("Invalid outbox recovery transfer");
  }
  return { account: value[0], sourceId: value[1] };
}

export function sameRecovery(
  left: StoredComposerRecovery | undefined,
  right: StoredComposerRecovery | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function transferClaims(
  storage: Storage,
  target: ComposerStorageTarget,
  legacy: StoredComposerState,
) {
  const stores = [legacy];
  const prefix = target.unscopedKey + ":account:";
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) {
      stores.push(
        readStoredOutboxStore(storage, {
          ...target,
          key,
          recoveryScope: decodeURIComponent(key.slice(prefix.length)),
        }),
      );
    }
  }
  return stores.flatMap((store) =>
    Object.entries(store.recovery).flatMap(([id, entry]) => {
      const transfer = readTransfer(id);
      return transfer ? [{ ...transfer, entry }] : [];
    }),
  );
}

export function legacySource(
  store: StoredComposerState,
  id: string,
): StoredComposerRecovery | undefined {
  const key = id.slice(id.indexOf(":") + 1);
  const session = store.sessions[key];
  return id.startsWith("legacy-session:")
    ? session && { sourceVersion: 4, sourceScopeKey: key, session }
    : store.recovery[key];
}

export function removeLegacySource(store: StoredComposerState, id: string): void {
  const key = id.slice(id.indexOf(":") + 1);
  if (id.startsWith("legacy-session:")) {
    delete store.sessions[key];
  } else {
    delete store.recovery[key];
  }
}

function protectArchivedInterrupts(
  state: ChatComposerScope,
  storage: Storage,
  target: ComposerStorageTarget,
  store: StoredComposerState,
  legacyTarget: ComposerStorageTarget,
  legacy: StoredComposerState,
  recovery: StoredComposerState["recovery"],
) {
  const scope = outboxStorageScope(state, true);
  if (!scope) {
    return false;
  }
  const changed = new Set<StoredComposerState>();
  for (const [id, entry] of Object.entries(recovery)) {
    const { session } = entry;
    const { queue, updatedAt } = session;
    if (!queue?.some(isCapturedInterrupt)) {
      continue;
    }
    const source = store.recovery[id] === entry ? store : legacy;
    const transfer = readTransfer(id);
    const unclaimed = source === legacy && !transfer;
    const captured = queue.filter(
      (item) =>
        isCapturedInterrupt(item) &&
        (!unclaimed || item.storageScope || item.attachmentPayload) &&
        outboxPayloadMatchesOwner(state, item, "recovery"),
    );
    if (!captured.length) {
      continue;
    }
    const mixed = hasStoredComposerDraftInput(session) || captured.length !== queue.length;
    const eligible = queue.every((item) => outboxPayloadMatchesOwner(state, item, "recovery"));
    const routes = [...Map.groupBy(captured, recoveryRoute).values()];
    const split = (mixed || routes.length > 1) && eligible;
    const claim = TRANSFER_PREFIX + JSON.stringify([target.recoveryScope, id]);
    if (split) {
      const extra =
        routes.length - Number(!mixed) + Number(unclaimed && id.startsWith("legacy-session:"));
      if (
        Object.keys(source.recovery).length + extra > MAX_RECOVERY_ROWS ||
        (unclaimed && (legacy.recovery[claim] || store.recovery[claim]))
      ) {
        source.recoveryBlocked = true;
        continue;
      }
    } else if ((transfer && !eligible) || captured.every((item) => item.storageScope === scope)) {
      continue;
    }
    if (transfer) {
      if (source === store && sameRecovery(legacy.recovery[id], entry)) {
        delete legacy.recovery[id];
        changed.add(legacy);
      }
      if (sameRecovery(legacySource(legacy, transfer.sourceId), entry)) {
        removeLegacySource(legacy, transfer.sourceId);
        changed.add(legacy);
      }
    }
    for (const item of captured) {
      item.storageScope = scope;
    }
    if (split) {
      if (unclaimed) {
        removeLegacySource(legacy, id);
        legacy.recovery[claim] = entry;
      }
      const draftRevision = recoveryArchive({ ...entry, id }).slot
        ? session.draftRevision
        : undefined;
      session.queue = mixed ? queue.filter((item) => !captured.includes(item)) : routes.shift();
      let key = "interrupt:" + id;
      for (const rows of routes) {
        const separate = { ...entry, session: { updatedAt, draftRevision, queue: rows } };
        while (source.recovery[key] && !sameRecovery(source.recovery[key], separate)) {
          key = "interrupt:" + key;
        }
        source.recovery[key] = separate;
      }
    }
    changed.add(source);
  }
  try {
    if (changed.has(legacy)) {
      writeStoredOutboxStore(storage, legacyTarget, legacy);
    }
    if (changed.has(store)) {
      writeStoredOutboxStore(storage, target, store);
    }
  } catch (error) {
    return isOutboxQuotaError(error) ? "quota" : "failed";
  }
  return changed.size > 0;
}

export function readChatOutboxRecovery(state: RecoveryHost, occupied?: ReadonlySet<string>) {
  return readRecovery(state, occupied, true);
}

function readRecovery(
  state: RecoveryHost,
  occupied: ReadonlySet<string> | undefined,
  protect: boolean | "quota",
): {
  entries: ChatOutboxRecoveryEntry[];
  blocked: boolean;
} {
  const storage = getSafeSessionStorage();
  if (!storage) {
    throw new Error("Browser storage is unavailable");
  }
  const target = storageTargetForComposer(state);
  const recovery: Record<string, StoredComposerRecovery> = {};
  const store = readProjectedOutboxStore(storage, target, state, protect);
  const pending =
    target.recoveryScope && !store.protectionPending
      ? planPendingComposerSessions(store, state, [], recovery)
      : undefined;
  const legacyTarget = storageTargetForGateway(state.settings?.gatewayUrl);
  const legacy = target.recoveryScope ? readStoredOutboxStore(storage, legacyTarget) : null;
  const add = (id: string, entry: StoredComposerRecovery, isLegacy = false) => {
    const account = readTransfer(id)?.account;
    if (account && account !== target.recoveryScope) {
      return;
    }
    const key = isLegacy && !account ? "legacy-recovery:" + id : id;
    if (recovery[key] && !sameRecovery(recovery[key], entry)) {
      throw new Error("Conflicting outbox recovery transfer");
    }
    recovery[key] ??= entry;
  };
  for (const [id, entry] of Object.entries(store.recovery)) {
    add(id, entry);
  }
  if (legacy) {
    const claims = transferClaims(storage, legacyTarget, legacy);
    const claimed = (id: string, entry: StoredComposerRecovery) =>
      claims.some((claim) => claim.sourceId === id && sameRecovery(claim.entry, entry));
    for (const [key, session] of Object.entries(legacy.sessions)) {
      const id = "legacy-session:" + key;
      const entry: StoredComposerRecovery = { sourceVersion: 4, sourceScopeKey: key, session };
      if (!claimed(id, entry)) {
        add(id, entry);
      }
    }
    for (const [key, entry] of Object.entries(legacy.recovery)) {
      if (!claimed("legacy-recovery:" + key, entry)) {
        add(key, entry, true);
      }
    }
    if (protect === true && !store.protectionRetryAt) {
      const result = protectArchivedInterrupts(
        state,
        storage,
        target,
        store,
        legacyTarget,
        legacy,
        recovery,
      );
      if (result) {
        return readRecovery(state, occupied, result === "failed" ? false : result);
      }
    }
  }
  return {
    entries: groupRecoveryEntries(
      Object.entries(recovery)
        .filter(
          ([, entry]) =>
            (hasStoredComposerDraftInput(entry.session) || Boolean(entry.session.queue?.length)) &&
            (entry.session.queue ?? []).every((item) =>
              outboxPayloadMatchesOwner(state, item, "recovery"),
            ),
        )
        .map(([id, entry]) =>
          Object.assign({}, entry, {
            id,
            owner: { gatewayOwner: target.gatewayOwner, recoveryScope: target.recoveryScope },
          }),
        ),
      state,
      store,
      occupied,
    ),
    blocked: Boolean(pending?.recoveryBlocked || store.recoveryBlocked || legacy?.recoveryBlocked),
  };
}

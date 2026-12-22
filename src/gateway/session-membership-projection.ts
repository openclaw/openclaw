import {
  readPreparedSessionEntryChange,
  readPreparedSessionEntryPublicationSource,
  type SessionEntryPublicationSource,
} from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { prepareCanonicalSessionReaderContinuation } from "../config/sessions/session-canonical-key.js";
import type {
  SessionMembershipFact,
  SessionMembershipSeed,
  SessionParticipantProjection,
} from "../config/sessions/session-membership-facts.types.js";
import { withPreparedSessionParticipants } from "../config/sessions/session-participant-prepared-read.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabases } from "../config/sessions/session-transcript-worker-runtime.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { notifyListeners } from "../shared/listeners.js";
import { retainOpenClawAgentDatabaseReadCandidates } from "../state/openclaw-agent-db.js";

type SessionMembershipProjectionTarget = {
  agentId: string;
  discoveryAgentId?: string | null;
  discoveryOrder?: number;
  storePath: string;
  identity: string | symbol;
  birthtime?: string;
  filename?: string;
};

type Store = {
  target: SessionMembershipProjectionTarget;
  read?: { changes: Extract<SessionRowChange, { sessionKey: string }>[]; rerun: boolean };
  initial: boolean;
  all: boolean;
  dirty: Set<string>;
  facts: Map<string, SessionMembershipFact>;
  seed?: SessionMembershipSeed;
  publishedSource?: SessionEntryPublicationSource;
};
const noMembership: readonly string[] = Object.freeze([]);
const noParticipants: SessionParticipantProjection = Object.freeze({});
type GroupTarget = Readonly<{ sessionKey: string; agentId: string }>;

function freezeFact(fact: SessionMembershipFact): SessionMembershipFact {
  for (const participant of fact[3].participants ?? []) {
    Object.freeze(participant.identity);
    Object.freeze(participant);
  }
  if (fact[3].participants) {
    Object.freeze(fact[3].participants);
  }
  Object.freeze(fact[3]);
  Object.freeze(fact[2]);
  if (fact[5]) {
    Object.freeze(fact[5]);
  }
  return Object.freeze(fact);
}

function compareSessionKeys(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    if (left.charCodeAt(index) !== right.charCodeAt(index)) {
      return left.codePointAt(index)! - right.codePointAt(index)!;
    }
  }
  return left.length - right.length;
}

export function createSessionMembershipProjection(options: { env?: NodeJS.ProcessEnv } = {}) {
  const env = { ...(options.env ?? process.env) };
  let stores = new Map<string | symbol, Store>();
  let aliases = new Map<string, Store>();
  let disposed = false;
  let pending: Promise<void> | undefined;
  let pendingRevision = 0;
  let pendingStoreCount = 0;
  let groups: ReadonlyMap<string, readonly GroupTarget[]> | undefined;
  const listeners = new Set<(sessionKey?: string) => void>();
  const publishMembership = (sessionKey?: string) => notifyListeners(listeners, sessionKey);
  const replaceFact = (store: Store, key: string, fact?: SessionMembershipFact) => {
    const previous = store.facts.get(key)?.[2] ?? noMembership;
    const next = fact?.[2] ?? noMembership;
    if (fact) {
      store.facts.set(key, freezeFact(fact));
    } else {
      store.facts.delete(key);
    }
    return (
      previous !== next &&
      (previous.length !== next.length || previous.some((id, index) => id !== next[index]))
    );
  };
  const storeNeedsPreparation = (store: Store) => store.all || store.dirty.size > 0;
  const needsPreparation = () => !disposed && pendingStoreCount > 0;
  function setAllPending(store: Store, all: boolean) {
    if (store.all === all) {
      return;
    }
    if (store.dirty.size === 0) {
      pendingStoreCount += all ? 1 : -1;
    }
    store.all = all;
    pendingRevision++;
  }
  function setKeyPending(store: Store, key: string, isPending: boolean) {
    if (isPending === store.dirty.has(key)) {
      return;
    }
    const wasPending = storeNeedsPreparation(store);
    if (isPending) {
      store.dirty.add(key);
    } else {
      store.dirty.delete(key);
    }
    if (!store.all) {
      if (wasPending !== storeNeedsPreparation(store)) {
        pendingStoreCount += isPending ? 1 : -1;
      }
      pendingRevision++;
    }
  }
  function updateTargets(
    targets: readonly SessionMembershipProjectionTarget[],
    seeds?: ReadonlyMap<string, SessionMembershipSeed>,
  ) {
    if (disposed) {
      return;
    }
    const next = new Map<string | symbol, Store>();
    const nextAliases = new Map<string, Store>();
    let nextPendingStoreCount = 0;
    for (const target of targets) {
      if (typeof target.identity !== "string") {
        continue;
      }
      let store = next.get(target.identity);
      if (!store) {
        const previous = stores.get(target.identity);
        store = (previous?.target.birthtime === target.birthtime ? previous : undefined) ?? {
          target: { ...target },
          initial: true,
          all: true,
          dirty: new Set<string>(),
          facts: new Map<string, SessionMembershipFact>(),
        };
        store.target = { ...target };
        next.set(target.identity, store);
        if (storeNeedsPreparation(store)) {
          nextPendingStoreCount++;
        }
      } else if (
        target.discoveryAgentId != null &&
        (store.target.discoveryAgentId == null ||
          (target.discoveryOrder ?? Number.MAX_SAFE_INTEGER) <
            (store.target.discoveryOrder ?? Number.MAX_SAFE_INTEGER))
      ) {
        store.target = {
          ...store.target,
          discoveryAgentId: target.discoveryAgentId,
          discoveryOrder: target.discoveryOrder,
        };
      }
      if (store.initial) {
        store.seed ??= seeds?.get(target.storePath);
      }
      nextAliases.set(target.storePath, store);
      if (target.filename) {
        nextAliases.set(target.filename, store);
      }
    }
    stores = next;
    pendingStoreCount = nextPendingStoreCount;
    aliases = nextAliases;
    pendingRevision++;
    groups = undefined;
  }
  function matching(change: { agentId?: string; storePath?: string }) {
    if (change.storePath) {
      const store = aliases.get(change.storePath);
      return store ? [store] : [];
    }
    return stores.values();
  }
  function invalidate(change: SessionRowChange) {
    if (
      disposed ||
      (!("all" in change) && (change.scope === "automation" || change.scope === "acp"))
    ) {
      return;
    }
    if ("all" in change) {
      if (typeof change.scope === "object" && change.scope.topology && !change.factsInvalidated) {
        return;
      }
      if (typeof change.scope === "string") {
        if (!change.factsInvalidated && change.scope !== "stores") {
          return;
        }
      }
      for (const store of matching(typeof change.scope === "string" ? {} : change.scope)) {
        setAllPending(store, true);
        if (change.factsInvalidated) {
          store.facts.clear();
          store.read = undefined;
        } else if (store.read) {
          store.read.rerun = true;
        }
      }
      publishMembership();
    } else {
      const facts = change.facts;
      const prepared = readPreparedSessionEntryChange(change, change.sessionKey);
      if (
        !change.factsInvalidated &&
        (!facts || facts.kind === "unchanged" || facts.kind === "owner" || facts.kind === "acp")
      ) {
        return;
      }
      const publication = readPreparedSessionEntryPublicationSource(change);
      let membershipChanged = false;
      for (const store of matching({ storePath: publication.canonicalPath ?? change.storePath })) {
        const source = prepared?.source;
        if (
          source &&
          (source.identity !== store.target.identity ||
            source.birthtime !== store.target.birthtime ||
            (store.publishedSource?.incarnation === source.incarnation &&
              store.publishedSource.revision !== undefined &&
              source.revision !== undefined &&
              store.publishedSource.revision > source.revision))
        ) {
          continue;
        }
        store.read?.changes.push(change);
        if (!change.factsInvalidated && facts?.kind === "replacement" && prepared?.projection) {
          membershipChanged =
            replaceFact(
              store,
              change.sessionKey,
              structuredClone(prepared.projection.membership),
            ) || membershipChanged;
          store.publishedSource = source;
          setKeyPending(store, change.sessionKey, false);
          continue;
        }
        if (change.factsInvalidated) {
          membershipChanged = replaceFact(store, change.sessionKey) || membershipChanged;
          setKeyPending(store, change.sessionKey, true);
          continue;
        }
        if (
          !facts ||
          facts.kind === "unchanged" ||
          facts.kind === "owner" ||
          facts.kind === "acp"
        ) {
          continue;
        }
        if (facts.kind === "removed") {
          membershipChanged = replaceFact(store, change.sessionKey) || membershipChanged;
          setKeyPending(store, change.sessionKey, false);
          continue;
        }
        const previous = store.facts.get(change.sessionKey);
        if (
          !previous ||
          !previous[4] ||
          store.initial ||
          store.all ||
          store.dirty.has(change.sessionKey) ||
          facts.kind === "replacement" ||
          (facts.kind === "entry" && previous[4] !== facts.previousSessionId) ||
          ((facts.kind === "member" || facts.kind === "category") &&
            previous[4] !== facts.sessionId) ||
          (facts.kind === "participants" && !facts.projection && facts.projectionChanged !== false)
        ) {
          membershipChanged = replaceFact(store, change.sessionKey) || membershipChanged;
          setKeyPending(store, change.sessionKey, true);
          continue;
        }
        let category = previous[1];
        let memberIds = previous[2];
        let memberAccess = previous[5];
        let participants = previous[3];
        let sessionId = previous[4];
        if (facts.kind === "entry") {
          category = facts.category;
          sessionId = facts.sessionId;
          if (facts.clearMembers) {
            memberIds = noMembership;
            memberAccess = undefined;
          }
        } else if (facts.kind === "member") {
          const levels = { ...memberAccess };
          delete levels[facts.identityId];
          if (facts.present && facts.access !== undefined) {
            levels[facts.identityId] = facts.access;
          }
          memberAccess = Object.keys(levels).length ? levels : undefined;
          memberIds = facts.present
            ? [...new Set([...memberIds, facts.identityId])].toSorted(compareSessionKeys)
            : memberIds.filter((identity) => identity !== facts.identityId);
        } else if (facts.kind === "category") {
          category = facts.category;
        } else if (facts.projection) {
          participants = {
            ...facts.projection,
            ...(facts.projection.participants
              ? {
                  participants: facts.projection.participants.map(({ identity }) => ({
                    identity: { ...identity },
                  })),
                }
              : {}),
          };
        }
        membershipChanged =
          replaceFact(store, change.sessionKey, [
            change.sessionKey,
            category,
            memberIds,
            participants,
            sessionId,
            ...(memberAccess ? ([memberAccess] as const) : ([] as const)),
          ]) || membershipChanged;
      }
      if (membershipChanged) {
        publishMembership(change.sessionKey);
      }
    }
    groups = undefined;
  }
  async function refresh() {
    if (needsPreparation()) {
      const selected = [...stores.values()].filter(storeNeedsPreparation);
      const requests = selected.map((store) => {
        const read: NonNullable<Store["read"]> = { changes: [], rerun: false };
        store.read = read;
        const seed = store.seed;
        store.seed = undefined;
        return { store, read, keys: store.all ? undefined : [...store.dirty], seed };
      });
      const nativeReaders = retainOpenClawAgentDatabaseReadCandidates(
        selected.flatMap(({ target }) => [
          { path: target.storePath },
          ...(target.filename ? [{ path: target.filename }] : []),
        ]),
        env,
      );
      const continuations: NonNullable<
        Awaited<ReturnType<typeof prepareCanonicalSessionReaderContinuation>>
      >[] = [];
      try {
        for (const database of nativeReaders.databases) {
          const continuation = await prepareCanonicalSessionReaderContinuation(database);
          if (continuation) {
            continuations.push(continuation);
          }
        }
        await withSessionHistoryWorkerDatabases(
          selected.map(({ target }) => ({
            agentId: target.agentId,
            path: target.filename ?? target.storePath,
            env,
          })),
          async (owners) => {
            for (const [index, request] of requests.entries()) {
              const { store, read, keys, seed } = request;
              const continuation = continuations.find(
                ({ receipt }) =>
                  receipt.identity === store.target.identity &&
                  receipt.birthtime === store.target.birthtime &&
                  receipt.agentId === store.target.agentId,
              );
              const result = await owners[index]!.readMembershipFacts({
                sessionKeys: keys,
                env,
                continuation: continuation?.receipt,
                ...(seed ? { seed } : {}),
              });
              await continuation?.prepareCurrent();
              continuation?.assertCurrent();
              if (disposed || stores.get(store.target.identity) !== store || store.read !== read) {
                continue;
              }
              store.read = undefined;
              if (
                result.identity !== undefined &&
                (result.identity !== store.target.identity ||
                  result.birthtime !== store.target.birthtime)
              ) {
                throw new Error("Session membership store changed before publication");
              }
              if (keys === undefined) {
                store.facts.clear();
                store.dirty.clear();
              } else {
                for (const key of keys) {
                  store.facts.delete(key);
                  setKeyPending(store, key, false);
                }
              }
              for (const fact of result.facts) {
                store.facts.set(fact[0], freezeFact(fact));
              }
              store.initial = false;
              setAllPending(store, read.rerun);
              groups = undefined;
              if (keys === undefined) {
                publishMembership();
              } else {
                keys.forEach(publishMembership);
              }
              const accepted = store.publishedSource;
              store.publishedSource = undefined;
              const readKeys = keys && new Set(keys);
              for (const change of read.changes) {
                if (!readKeys || readKeys.has(change.sessionKey)) {
                  invalidate(change);
                }
              }
              store.publishedSource = accepted;
            }
          },
          sessionStoreLane,
        );
      } finally {
        for (const continuation of continuations.toReversed()) {
          continuation.release();
        }
        nativeReaders.release();
      }
    }
  }
  function pass(): Promise<void> {
    if (!needsPreparation()) {
      return pending ?? Promise.resolve();
    }
    return (pending ??= refresh().finally(() => {
      pending = undefined;
    }));
  }
  function prepare(): Promise<void> {
    return pending ? pending.then(pass) : pass();
  }
  function membership(storePath: string, sessionKey: string) {
    const store = aliases.get(storePath);
    return !disposed && store ? (store.facts.get(sessionKey)?.[2] ?? noMembership) : undefined;
  }
  function ready(storePath: string, sessionKey: string) {
    const store = aliases.get(storePath);
    return Boolean(
      !disposed && store && !store.initial && !store.all && !store.dirty.has(sessionKey),
    );
  }
  return {
    updateTargets,
    invalidate,
    onMembershipChange(this: void, listener: (sessionKey?: string) => void) {
      listeners.add(listener);
    },
    prepare,
    membership,
    access(this: void, storePath: string, sessionKey: string, identityId: string) {
      return !disposed
        ? aliases.get(storePath)?.facts.get(sessionKey)?.[5]?.[identityId]
        : undefined;
    },
    ready,
    get pendingRevision() {
      return pendingRevision;
    },
    pendingKeys(storePath: string): ReadonlySet<string> | undefined {
      const store = aliases.get(storePath);
      return !disposed && store && !store.initial && !store.all ? store.dirty : undefined;
    },
    matchesSession(storePath: string, sessionKey: string, sessionId: string | undefined) {
      return (
        ready(storePath, sessionKey) &&
        (aliases.get(storePath)?.facts.get(sessionKey)?.[4] ?? undefined) === sessionId
      );
    },
    get needsPreparation() {
      return needsPreparation();
    },
    needsPreparationFor<T>(
      candidates: Iterable<T>,
      resolve: (candidate: T) => { key: string; storeTarget: { storePath: string } } | undefined,
    ) {
      if (needsPreparation()) {
        for (const candidate of candidates) {
          const row = resolve(candidate);
          if (row && !ready(row.storeTarget.storePath, row.key)) {
            return true;
          }
        }
      }
      return false;
    },
    needsPreparationIn(paths: Iterable<string>) {
      for (const path of paths) {
        const store = aliases.get(path);
        if (store && storeNeedsPreparation(store)) {
          return true;
        }
      }
      return false;
    },
    get published() {
      return !disposed && ![...stores.values()].some((store) => store.initial);
    },
    withPreparedParticipantRead<T>(consume: () => T): T {
      if (disposed) {
        throw new Error("Session membership projection is disposed");
      }
      return withPreparedSessionParticipants((identity, sessionKey) => {
        const store = stores.get(identity);
        return store ? (store.facts.get(sessionKey)?.[3] ?? noParticipants) : undefined;
      }, consume);
    },
    groupTargets(): ReadonlyMap<string, readonly GroupTarget[]> {
      if (!groups) {
        const next = new Map<string, GroupTarget[]>();
        const discovered = [...stores.values()]
          .filter(({ target }) => target.discoveryAgentId !== null)
          .toSorted(
            (left, right) =>
              (left.target.discoveryOrder ?? Number.MAX_SAFE_INTEGER) -
              (right.target.discoveryOrder ?? Number.MAX_SAFE_INTEGER),
          );
        for (const store of discovered) {
          for (const key of [...store.facts.keys()].toSorted(compareSessionKeys)) {
            const category = store.facts.get(key)![1];
            if (!category) {
              continue;
            }
            const targets = next.get(category) ?? [];
            targets.push(
              Object.freeze({
                sessionKey: key,
                agentId: store.target.discoveryAgentId ?? store.target.agentId,
              }),
            );
            next.set(category, targets);
          }
        }
        for (const targets of next.values()) {
          Object.freeze(targets);
        }
        groups = next;
      }
      return groups;
    },
    dispose() {
      disposed = true;
      stores.clear();
      pendingStoreCount = 0;
      aliases.clear();
      listeners.clear();
      groups = undefined;
    },
  };
}

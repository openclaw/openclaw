import {
  readPreparedSessionEntryChange,
  readPreparedSessionEntryPublicationSource,
  type SessionEntryPublicationSource,
} from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { prepareCanonicalSessionReaderContinuation } from "../config/sessions/session-canonical-key.js";
import type {
  SessionMembershipFact,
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
  /** Publications during the in-flight read replay over its snapshot. */
  read?: { changes: Extract<SessionRowChange, { sessionKey: string }>[]; rerun: boolean };
  initial: boolean;
  all: boolean;
  dirty: Set<string>;
  facts: Map<string, SessionMembershipFact>;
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

// SQLite BINARY compares UTF-8; UTF-16 string sorting reverses supplementary/BMP keys.
function compareSessionKeys(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    if (left.charCodeAt(index) !== right.charCodeAt(index)) {
      return left.codePointAt(index)! - right.codePointAt(index)!;
    }
  }
  return left.length - right.length;
}

/** Committed session publications are the only refresh clock for these derived facts. */
export function createSessionMembershipProjection(options: { env?: NodeJS.ProcessEnv } = {}) {
  const env = { ...(options.env ?? process.env) };
  let stores = new Map<string | symbol, Store>();
  let aliases = new Map<string, Store>();
  let disposed = false;
  let pending: Promise<void> | undefined;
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
  const needsPreparation = () => !disposed && [...stores.values()].some(storeNeedsPreparation);
  function updateTargets(targets: readonly SessionMembershipProjectionTarget[]) {
    if (disposed) {
      return;
    }
    const next = new Map<string | symbol, Store>();
    const nextAliases = new Map<string, Store>();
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
        // Preserve first-admitted physical-store order while every locator shares its facts.
        store.target = { ...target };
        next.set(target.identity, store);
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
      nextAliases.set(target.storePath, store);
      if (target.filename) {
        nextAliases.set(target.filename, store);
      }
    }
    stores = next;
    aliases = nextAliases;
    groups = undefined;
  }
  function matching(change: { agentId?: string; storePath?: string }) {
    if (change.storePath) {
      const store = aliases.get(change.storePath);
      return store ? [store] : [];
    }
    // Shared physical stores can contain keys from any logical agent.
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
        // Config/catalog/profile/model publications do not change compact facts.
        // updateTargets admits config changes to physical store identity or birthtime.
        if (!change.factsInvalidated && change.scope !== "stores") {
          return;
        }
      }
      for (const store of matching(typeof change.scope === "string" ? {} : change.scope)) {
        store.all = true;
        if (change.factsInvalidated) {
          // Uncertain facts stay revoked: the in-flight snapshot may predate the write.
          store.facts.clear();
          store.read = undefined;
        } else if (store.read) {
          // The in-flight read still publishes, then the whole store reads again.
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
          store.dirty.delete(change.sessionKey);
          continue;
        }
        if (change.factsInvalidated) {
          membershipChanged = replaceFact(store, change.sessionKey) || membershipChanged;
          store.dirty.add(change.sessionKey);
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
          store.dirty.delete(change.sessionKey);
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
          store.dirty.add(change.sessionKey);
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
        return { store, read, keys: store.all ? undefined : [...store.dirty] };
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
              const { store, read, keys } = request;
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
                  store.dirty.delete(key);
                }
              }
              for (const fact of result.facts) {
                store.facts.set(fact[0], freezeFact(fact));
              }
              store.initial = false;
              store.all = read.rerun;
              groups = undefined;
              // Preparation can restore grants after an uncertain publication.
              if (keys === undefined) {
                publishMembership();
              } else {
                keys.forEach(publishMembership);
              }
              // Publications during the read may postdate the snapshot; reapply them per key.
              // Each was accepted on arrival, so replay skips the store-wide revision filter.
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
  /**
   * Join the in-flight read, then at most one read covering this call's start. Later
   * invalidations wait for the next caller or the background drain.
   */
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
    /** Every admitted store has completed at least one read. */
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
      aliases.clear();
      listeners.clear();
      groups = undefined;
    },
  };
}

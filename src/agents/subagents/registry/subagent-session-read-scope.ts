import type { ExecRequestOwner } from "../../../infra/exec-request-context.js";
import { freezeTrustedJsonSnapshot } from "../../../shared/immutable-data.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

type RunIdentity = Pick<SubagentRunReadRecord, "childSessionKey" | "requesterSessionKey">;
type LookupIdentity = RunIdentity &
  Pick<
    SubagentRunReadRecord,
    | "runId"
    | "swarmRunId"
    | "schedulerSlotId"
    | "controllerSessionKey"
    | "collect"
    | "swarmRequesterSessionKey"
  > &
  Pick<SubagentRunRecord, "requesterTurnRunId">;

function buildChildren(runGroups: readonly Iterable<RunIdentity>[]) {
  const children = new Map<string, Set<string>>();
  for (const runs of runGroups) {
    for (const run of runs) {
      const child = run.childSessionKey.trim();
      if (!child) {
        continue;
      }
      const siblings = children.get(run.requesterSessionKey) ?? new Set<string>();
      siblings.add(child);
      children.set(run.requesterSessionKey, siblings);
    }
  }
  return children;
}

function collectKeys(
  sessionKeys: readonly string[],
  ...childrenForRequester: Array<(requester: string) => Iterable<string>>
): Set<string> {
  const selected = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  // Include superseded edges; the read index owns the global latest-child veto.
  for (const requester of selected) {
    for (const children of childrenForRequester) {
      for (const child of children(requester)) {
        selected.add(child);
      }
    }
  }
  return selected;
}

/** Select a complete requester closure; the read index still owns generation and liveness policy. */
export function collectSubagentSessionReadKeys(
  sessionKeys: readonly string[],
  ...runGroups: Iterable<RunIdentity>[]
): Set<string> {
  const children = buildChildren(runGroups);
  return collectKeys(sessionKeys, (requester) => children.get(requester) ?? []);
}

type LookupMembership = {
  cacheKey: string;
  entry: LookupIdentity;
  runId: string;
  swarmRunId?: string;
  schedulerSlotId?: string;
  requesterTurnRunId?: string;
  requester: string;
  child: string;
  controller: string;
  swarmRequester: string;
  order: number;
  execOwners?: readonly ExecRequestOwner[];
};
type SessionBuckets = {
  children: Map<string, Map<string, number>>;
  byChild: Map<string, Set<LookupMembership>>;
  byOwner: Map<string, Set<LookupMembership>>;
};

/** Derived membership only; the cache's snapshot Map remains the record owner. */
export class SubagentSessionReadLookup {
  #memberships = new Map<string, LookupMembership>();
  #byAlias = new Map<string, Set<LookupMembership>>();
  #byRequesterTurn = new Map<string, Set<LookupMembership>>();
  #byControllerOrSwarmRequester = new Map<string, Set<LookupMembership>>();
  #byExecRequest = new Map<ExecRequestOwner | string, Set<LookupMembership>>();
  #sessions?: SessionBuckets;
  #topology?: readonly Readonly<RunIdentity>[];
  #nextOrder = 0;

  constructor(entries: Iterable<readonly [string, LookupIdentity]> = []) {
    for (const [cacheKey, entry] of entries) {
      this.set(cacheKey, entry);
    }
  }

  set(
    cacheKey: string,
    entry: LookupIdentity | undefined,
    execOwners?: readonly ExecRequestOwner[],
  ): void {
    const previous = this.#memberships.get(cacheKey);
    if (
      previous?.entry.childSessionKey !== entry?.childSessionKey ||
      previous?.entry.requesterSessionKey !== entry?.requesterSessionKey
    ) {
      this.#topology = undefined;
    }
    if (!entry) {
      if (previous) {
        this.#index(previous, false);
        this.#memberships.delete(cacheKey);
      }
      return;
    }
    const child = entry.childSessionKey.trim();
    const requester = entry.requesterSessionKey;
    const controller = resolveControllerSessionKey(entry);
    const swarmRequester = entry.collect ? entry.swarmRequesterSessionKey?.trim() || "" : "";
    if (
      previous &&
      previous.runId === entry.runId &&
      previous.swarmRunId === entry.swarmRunId &&
      previous.schedulerSlotId === entry.schedulerSlotId &&
      previous.requesterTurnRunId === entry.requesterTurnRunId &&
      previous.child === child &&
      previous.requester === requester &&
      previous.controller === controller &&
      previous.swarmRequester === swarmRequester &&
      previous.execOwners === execOwners
    ) {
      previous.entry = entry;
      return;
    }
    if (previous) {
      this.#index(previous, false);
    }
    const membership: LookupMembership = {
      cacheKey,
      entry,
      runId: entry.runId,
      swarmRunId: entry.swarmRunId,
      schedulerSlotId: entry.schedulerSlotId,
      requesterTurnRunId: entry.requesterTurnRunId,
      child,
      requester,
      controller,
      swarmRequester,
      order: previous?.order ?? this.#nextOrder++,
      execOwners,
    };
    this.#memberships.set(cacheKey, membership);
    this.#index(membership);
  }

  /** Broad publications invalidate relationships without rebuilding the eager run-ID index. */
  invalidateSessions(): void {
    this.#sessions = undefined;
    this.#topology = undefined;
  }

  /** Durable comparison bases share immutable links until their row owner changes. */
  captureTopology(): readonly Readonly<RunIdentity>[] {
    return (this.#topology ??= freezeTrustedJsonSnapshot(
      [...this.#memberships.values()]
        .map(({ entry: { childSessionKey, requesterSessionKey } }) => ({
          childSessionKey,
          requesterSessionKey,
        }))
        .toSorted(
          (left, right) =>
            left.childSessionKey.localeCompare(right.childSessionKey) ||
            left.requesterSessionKey.localeCompare(right.requesterSessionKey),
        ),
    ));
  }

  #sessionBuckets(): SessionBuckets {
    if (!this.#sessions) {
      this.#sessions = {
        children: new Map(),
        byChild: new Map(),
        byOwner: new Map(),
      };
      for (const membership of this.#memberships.values()) {
        membership.child = membership.entry.childSessionKey.trim();
        membership.requester = membership.entry.requesterSessionKey;
        this.#indexSession(membership);
      }
    }
    return this.#sessions;
  }

  #indexSession(membership: LookupMembership, add = true): void {
    const buckets = this.#sessions;
    if (!buckets) {
      return;
    }
    const { requester, controller, child } = membership;
    for (const owner of new Set([requester.trim(), controller.trim()])) {
      this.#updateBucket(buckets.byOwner, owner, membership, add);
    }
    if (child) {
      const children = buckets.children.get(requester) ?? new Map<string, number>();
      const count = (children.get(child) ?? 0) + (add ? 1 : -1);
      if (count > 0) {
        children.set(child, count);
      } else {
        children.delete(child);
      }
      if (children.size) {
        buckets.children.set(requester, children);
      } else {
        buckets.children.delete(requester);
      }
      this.#updateBucket(buckets.byChild, child, membership, add);
    }
  }

  selectRunIds(ids: ReadonlySet<string>, additionalCacheKeys: readonly string[] = []): string[] {
    const direct = [...ids].filter((id) => id && this.#memberships.get(id)?.runId === id);
    return this.#select(this.#byAlias, ids, [...direct, ...additionalCacheKeys]);
  }

  selectRequesterTurn(requesterTurnRunId: string): string[] {
    return this.#select(this.#byRequesterTurn, new Set([requesterTurnRunId]));
  }

  selectSessions(sessionKeys: readonly string[], live: SubagentSessionReadLookup) {
    const buckets = this.#sessionBuckets();
    const liveBuckets = live.#sessionBuckets();
    const selected = collectKeys(
      sessionKeys,
      (requester) => buckets.children.get(requester)?.keys() ?? [],
      (requester) => liveBuckets.children.get(requester)?.keys() ?? [],
    );
    return { sessionKeys: selected, cacheKeys: this.#select(buckets.byChild, selected) };
  }

  selectChildren(
    childKeys: ReadonlySet<string>,
    additionalCacheKeys: readonly string[] = [],
  ): string[] {
    return this.#select(this.#sessionBuckets().byChild, childKeys, additionalCacheKeys);
  }

  selectControllers(controllerKeys: ReadonlySet<string>, includeSwarmRequesters = false): string[] {
    const selected = this.#select(this.#byControllerOrSwarmRequester, controllerKeys);
    return includeSwarmRequesters
      ? selected
      : selected.filter((key) => controllerKeys.has(this.#memberships.get(key)!.controller));
  }

  selectExecRequests(owners: readonly ExecRequestOwner[], originKey?: string): string[] {
    return this.#select(this.#byExecRequest, originKey ? [originKey, ...owners] : owners);
  }

  childrenForRequester(requester: string): Iterable<string> {
    return this.#sessionBuckets().children.get(requester)?.keys() ?? [];
  }

  /** Include every generation of selected children, even after an ownership move. */
  selectReadScope(
    sessionKeys: readonly string[],
    other: SubagentSessionReadLookup,
    descendants: boolean,
    additionalCacheKeys: readonly string[] = [],
  ): string[] {
    const owners = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
    const children = new Set(descendants ? owners : []);
    const buckets = this.#sessionBuckets();
    const otherBuckets = other.#sessionBuckets();
    for (const owner of owners) {
      for (const lookup of [buckets, otherBuckets]) {
        for (const row of lookup.byOwner.get(owner) ?? []) {
          if (row.child) {
            children.add(row.child);
            if (descendants) {
              owners.add(row.child);
            }
          }
        }
      }
    }
    const keys = new Set([
      ...this.#select(buckets.byOwner, owners),
      ...this.selectChildren(children),
      ...additionalCacheKeys.filter((key) => this.#memberships.has(key)),
    ]);
    return [...keys].toSorted(
      (a, b) => this.#memberships.get(a)!.order - this.#memberships.get(b)!.order,
    );
  }

  #select<K>(
    buckets: Map<K, Set<LookupMembership>>,
    keys: Iterable<K>,
    additionalCacheKeys: readonly string[] = [],
  ): string[] {
    const selected = new Set<LookupMembership>();
    for (const key of keys) {
      for (const membership of buckets.get(key) ?? []) {
        selected.add(membership);
      }
    }
    for (const key of additionalCacheKeys) {
      const membership = this.#memberships.get(key);
      if (membership) {
        selected.add(membership);
      }
    }
    if (selected.size === this.#memberships.size) {
      return [...this.#memberships.keys()];
    }
    // Bucket traversal can change after a move; snapshot iteration order cannot.
    return [...selected]
      .toSorted((left, right) => left.order - right.order)
      .map((row) => row.cacheKey);
  }

  #updateBucket<K>(
    buckets: Map<K, Set<LookupMembership>>,
    key: K,
    membership: LookupMembership,
    add = true,
  ) {
    const bucket = buckets.get(key) ?? new Set<LookupMembership>();
    if (add) {
      bucket.add(membership);
    } else {
      bucket.delete(membership);
    }
    if (bucket.size) {
      buckets.set(key, bucket);
    } else {
      buckets.delete(key);
    }
  }

  #index(membership: LookupMembership, add = true) {
    if (membership.requesterTurnRunId) {
      this.#updateBucket(this.#byRequesterTurn, membership.requesterTurnRunId, membership, add);
    }
    for (const id of [membership.runId, membership.swarmRunId, membership.schedulerSlotId]) {
      if (id && (id !== membership.cacheKey || id !== membership.runId)) {
        this.#updateBucket(this.#byAlias, id, membership, add);
      }
    }
    const { controller, swarmRequester, execOwners } = membership;
    if (controller) {
      this.#updateBucket(this.#byControllerOrSwarmRequester, controller, membership, add);
    }
    if (swarmRequester && swarmRequester !== controller) {
      this.#updateBucket(this.#byControllerOrSwarmRequester, swarmRequester, membership, add);
    }
    for (const owner of execOwners ?? []) {
      this.#updateBucket(this.#byExecRequest, owner, membership, add);
      if (owner.identity.sessionKey) {
        this.#updateBucket(this.#byExecRequest, owner.identity.sessionKey, membership, add);
      }
    }
    this.#indexSession(membership, add);
  }
}

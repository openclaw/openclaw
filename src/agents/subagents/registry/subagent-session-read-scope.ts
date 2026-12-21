import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ExecRequestOwner } from "../../../infra/exec-request-context.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../../../sessions/session-key-utils.js";
import { freezeTrustedJsonSnapshot } from "../../../shared/immutable-data.js";
import {
  createSubagentReadRequesterResolver,
  resolveRecordedRequester,
  resolveSubagentChildAgentId,
  resolveSubagentSessionAddress,
} from "./subagent-child-owner-match.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

type RunIdentity = Pick<SubagentRunReadRecord, "childSessionKey" | "requesterSessionKey">;
type LookupIdentity = RunIdentity &
  Pick<
    SubagentRunReadRecord,
    | "runId"
    | "childAgentId"
    | "requesterAgentId"
    | "swarmRunId"
    | "schedulerSlotId"
    | "controllerSessionKey"
    | "collect"
    | "swarmRequesterSessionKey"
  > &
  Pick<SubagentRunRecord, "requesterTurnRunId">;

export function buildSubagentSessionChildren(
  ...runGroups: Iterable<RunIdentity>[]
): Map<string, Set<string>> {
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
  for (const requester of selected) {
    for (const children of childrenForRequester) {
      for (const child of children(requester)) {
        selected.add(child);
      }
    }
  }
  return selected;
}

export function collectSubagentSessionReadKeys(
  sessionKeys: readonly string[],
  ...runGroups: Iterable<RunIdentity>[]
): Set<string> {
  const children = buildSubagentSessionChildren(...runGroups);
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
  canonical?: { requester: string; child: string };
};
type ChildBuckets = {
  children: Map<string, Map<string, number>>;
  byChild: Map<string, Set<LookupMembership>>;
};
type SessionBuckets = ChildBuckets & {
  byOwner: Map<string, Set<LookupMembership>>;
};

export type SubagentSessionReadContext = {
  cfg?: OpenClawConfig | null;
  requesterAgentId?: string;
};

export class SubagentSessionReadLookup {
  #memberships = new Map<string, LookupMembership>();
  #byAlias = new Map<string, Set<LookupMembership>>();
  #byRequesterTurn = new Map<string, Set<LookupMembership>>();
  #byControllerOrSwarmRequester = new Map<string, Set<LookupMembership>>();
  #byExecRequest = new Map<ExecRequestOwner | string, Set<LookupMembership>>();
  #sessions?: SessionBuckets;
  #canonicalSessions?: {
    cfg: OpenClawConfig | null | undefined;
    resolveRequester: typeof resolveRecordedRequester;
    buckets: ChildBuckets;
  };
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
      this.#indexCanonicalSession(previous, false);
      previous.entry = entry;
      this.#indexCanonicalSession(previous);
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

  invalidateSessions(): void {
    this.#sessions = undefined;
    this.#canonicalSessions = undefined;
    this.#topology = undefined;
  }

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

  #canonicalSessionBuckets(cfg?: OpenClawConfig | null): ChildBuckets {
    if (!this.#canonicalSessions || this.#canonicalSessions.cfg !== cfg) {
      const buckets: ChildBuckets = { children: new Map(), byChild: new Map() };
      this.#canonicalSessions = {
        cfg,
        resolveRequester: cfg ? createSubagentReadRequesterResolver(cfg) : resolveRecordedRequester,
        buckets,
      };
      for (const membership of this.#memberships.values()) {
        membership.child = membership.entry.childSessionKey.trim();
        membership.requester = membership.entry.requesterSessionKey;
        this.#indexCanonicalSession(membership);
      }
    }
    return this.#canonicalSessions.buckets;
  }

  #indexCanonicalSession(membership: LookupMembership, add = true): void {
    const projection = this.#canonicalSessions;
    if (!projection) {
      return;
    }
    if (add) {
      const child = resolveSubagentSessionAddress(
        membership.child,
        resolveSubagentChildAgentId(membership.entry),
      );
      const requester = resolveSubagentSessionAddress(
        membership.requester,
        projection.resolveRequester(membership.entry),
      );
      membership.canonical =
        child === membership.child && requester === membership.requester
          ? undefined
          : { child, requester };
    }
    this.#indexSession(membership, add, projection.buckets, membership.canonical);
    if (!add) {
      membership.canonical = undefined;
    }
  }

  #indexSession(
    membership: LookupMembership,
    add = true,
    buckets: SessionBuckets | ChildBuckets | undefined = this.#sessions,
    keys: Pick<LookupMembership, "requester" | "child"> = membership,
  ): void {
    if (!buckets) {
      return;
    }
    const { requester, child } = keys;
    const raw = "byOwner" in buckets;
    if (raw) {
      for (const owner of new Set([requester.trim(), membership.controller.trim()])) {
        this.#updateBucket(buckets.byOwner, owner, membership, add);
      }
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
      // Keep both traversal orders. The raw index already covers unchanged child addresses.
      if (raw || child !== membership.child) {
        this.#updateBucket(buckets.byChild, child, membership, add);
      }
    }
  }

  compareRunOrder(left: string, right: string): number {
    return (this.#memberships.get(left)?.order ?? 0) - (this.#memberships.get(right)?.order ?? 0);
  }

  selectRunIds(ids: ReadonlySet<string>, additionalCacheKeys: readonly string[] = []): string[] {
    const direct = [...ids].filter((id) => id && this.#memberships.get(id)?.runId === id);
    return this.#select(this.#byAlias, ids, [...direct, ...additionalCacheKeys]);
  }

  selectRequesterTurn(requesterTurnRunId: string): string[] {
    return this.#select(this.#byRequesterTurn, new Set([requesterTurnRunId]));
  }

  selectSessions(
    sessionKeys: readonly string[],
    live: SubagentSessionReadLookup,
    context?: SubagentSessionReadContext,
  ) {
    // Compact reads resolve retained aliases; full-row scopes keep their raw index.
    const buckets = this.#canonicalSessionBuckets(context?.cfg);
    const liveBuckets = live.#canonicalSessionBuckets(context?.cfg);
    const raw = this.#sessionBuckets();
    const liveRaw = live.#sessionBuckets();
    const resolveRequester = this.#canonicalSessions!.resolveRequester;
    const roots = sessionKeys.flatMap((key) => [
      normalizeSessionKeyPreservingOpaquePeerIds(key),
      resolveSubagentSessionAddress(
        key,
        context?.requesterAgentId ?? resolveRequester({ requesterSessionKey: key }),
      ),
    ]);
    const selected = collectKeys(
      roots,
      (requester) => buckets.children.get(requester)?.keys() ?? [],
      (requester) => liveBuckets.children.get(requester)?.keys() ?? [],
      (requester) => raw.children.get(requester)?.keys() ?? [],
      (requester) => liveRaw.children.get(requester)?.keys() ?? [],
    );
    // Raw and canonical buckets share memberships. Merge them before restoring insertion order.
    return {
      sessionKeys: selected,
      cacheKeys: this.#select(buckets.byChild, selected, undefined, raw.byChild),
      liveCacheKeys: live.#select(liveBuckets.byChild, selected, undefined, liveRaw.byChild),
    };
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
    rawBuckets?: Map<K, Set<LookupMembership>>,
  ): string[] {
    const selected = new Set<LookupMembership>();
    for (const key of keys) {
      for (const membership of buckets.get(key) ?? []) {
        selected.add(membership);
      }
      const raw = rawBuckets?.get(key);
      if (raw) {
        for (const membership of raw) {
          selected.add(membership);
        }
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
    this.#indexCanonicalSession(membership, add);
  }
}

import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ExecRequestOwner } from "../../../infra/exec-request-context.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../../../sessions/session-key-utils.js";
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
  canonical?: { requester: string | undefined; child: string };
  legacyRequester?: string;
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
  #sessions: SessionBuckets = {
    children: new Map(),
    byChild: new Map(),
    byOwner: new Map(),
  };
  #canonicalSessions: ChildBuckets = { children: new Map(), byChild: new Map() };
  #byLegacyRequester = new Map<string, Set<LookupMembership>>();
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
      previous.entry.childAgentId === entry.childAgentId &&
      previous.entry.requesterAgentId === entry.requesterAgentId &&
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
    const normalizedRequester = normalizeSessionKeyPreservingOpaquePeerIds(requester);
    const qualifiedRequester = normalizedRequester.startsWith("agent:");
    const legacyRequester =
      entry.requesterAgentId === undefined && !qualifiedRequester ? normalizedRequester : undefined;
    const canonicalRequester = legacyRequester
      ? undefined
      : qualifiedRequester
        ? normalizedRequester
        : resolveSubagentSessionAddress(requester, resolveRecordedRequester(entry));
    const normalizedChild = normalizeSessionKeyPreservingOpaquePeerIds(child);
    const canonicalChild = normalizedChild.startsWith("agent:")
      ? normalizedChild
      : resolveSubagentSessionAddress(child, resolveSubagentChildAgentId(entry));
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
      canonical:
        canonicalChild !== child || canonicalRequester !== requester
          ? { child: canonicalChild, requester: canonicalRequester }
          : undefined,
      legacyRequester,
    };
    this.#memberships.set(cacheKey, membership);
    this.#index(membership);
  }

  captureTopology(roots: Iterable<string>) {
    const sessionKeys = new Set(roots);
    const links: RunIdentity[] = [];
    for (const requester of sessionKeys) {
      for (const key of this.selectRequester(requester)) {
        const { childSessionKey, requesterSessionKey } = this.#memberships.get(key)!.entry;
        const child = childSessionKey.trim();
        if (child) {
          links.push({ childSessionKey, requesterSessionKey });
          sessionKeys.add(child);
        }
      }
    }
    links.sort(
      (left, right) =>
        left.childSessionKey.localeCompare(right.childSessionKey) ||
        left.requesterSessionKey.localeCompare(right.requesterSessionKey),
    );
    return { links, sessionKeys };
  }

  #indexSession(
    membership: LookupMembership,
    add: boolean,
    buckets: SessionBuckets | ChildBuckets,
    keys: { requester: string | undefined; child: string },
  ): void {
    const { requester, child } = keys;
    const raw = "byOwner" in buckets;
    if (raw) {
      const requesterKey = membership.requester.trim();
      const controllerKey = membership.controller.trim();
      this.#updateBucket(buckets.byOwner, requesterKey, membership, add);
      if (controllerKey !== requesterKey) {
        this.#updateBucket(buckets.byOwner, controllerKey, membership, add);
      }
    }
    if (child && requester !== undefined) {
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
    }
    if (child && (raw || child !== membership.child)) {
      this.#updateBucket(buckets.byChild, child, membership, add);
    }
  }

  *#canonicalChildrenForRequester(
    requester: string,
    resolveRequester: typeof resolveRecordedRequester,
  ): Iterable<string> {
    yield* this.#canonicalSessions.children.get(requester)?.keys() ?? [];
    const bare = requester.startsWith("agent:")
      ? requester.slice(requester.indexOf(":", 6) + 1)
      : requester;
    for (const { entry, canonical } of this.#byLegacyRequester.get(bare) ?? []) {
      if (
        canonical?.child &&
        resolveSubagentSessionAddress(entry.requesterSessionKey, resolveRequester(entry)) ===
          requester
      ) {
        yield canonical.child;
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
    const buckets = this.#canonicalSessions;
    const liveBuckets = live.#canonicalSessions;
    const raw = this.#sessions;
    const liveRaw = live.#sessions;
    const resolveRequester = context?.cfg
      ? createSubagentReadRequesterResolver(context.cfg)
      : resolveRecordedRequester;
    const roots = sessionKeys.flatMap((key) => [
      normalizeSessionKeyPreservingOpaquePeerIds(key),
      resolveSubagentSessionAddress(
        key,
        context?.requesterAgentId ?? resolveRequester({ requesterSessionKey: key }),
      ),
    ]);
    const selected = collectKeys(
      roots,
      (requester) => this.#canonicalChildrenForRequester(requester, resolveRequester),
      (requester) => live.#canonicalChildrenForRequester(requester, resolveRequester),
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
    return this.#select(this.#sessions.byChild, childKeys, additionalCacheKeys);
  }

  someController(key: string, matches: (cacheKey: string) => boolean): boolean {
    for (const row of this.#byControllerOrSwarmRequester.get(key) ?? []) {
      const id = row.cacheKey;
      if (row.controller === key && this.#memberships.get(id) === row && matches(id)) {
        return true;
      }
    }
    return false;
  }

  selectControllers(
    controllerKeys: ReadonlySet<string>,
    includeSwarmRequesters = false,
    additionalCacheKeys: readonly string[] = [],
  ): string[] {
    const selected = this.#select(
      this.#byControllerOrSwarmRequester,
      controllerKeys,
      additionalCacheKeys,
    );
    return includeSwarmRequesters
      ? selected
      : selected.filter((key) => controllerKeys.has(this.#memberships.get(key)!.controller));
  }

  selectRequester(requester: string): string[] {
    return this.#select(this.#sessions.byOwner, [requester.trim()]).filter(
      (key) => this.#memberships.get(key)!.requester === requester,
    );
  }

  selectExecRequests(owners: readonly ExecRequestOwner[], originKey?: string): string[] {
    return this.#select(this.#byExecRequest, originKey ? [originKey, ...owners] : owners);
  }

  childrenForRequester(requester: string): Iterable<string> {
    return this.#sessions.children.get(requester)?.keys() ?? [];
  }

  selectReadScope(
    sessionKeys: readonly string[],
    other: SubagentSessionReadLookup,
    descendants: boolean,
    additionalCacheKeys: readonly string[] = [],
  ): string[] {
    const owners = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
    const children = new Set(descendants ? owners : []);
    const buckets = this.#sessions;
    const otherBuckets = other.#sessions;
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
    this.#indexSession(membership, add, this.#sessions, membership);
    if (membership.canonical) {
      this.#indexSession(membership, add, this.#canonicalSessions, membership.canonical);
    }
    if (membership.legacyRequester) {
      this.#updateBucket(this.#byLegacyRequester, membership.legacyRequester, membership, add);
    }
  }
}

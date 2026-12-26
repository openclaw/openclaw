import type { AsyncLocalStorage } from "node:async_hooks";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
} from "../config/sessions/session-actor-storage-binding.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import {
  awaitSessionProjectionPreparation,
  sessionProjectionNotReady,
} from "./session-projection-work.js";
import type { createSessionRowPlacementProjection } from "./session-row-placement-projection.js";
import {
  SessionRowFactsPending,
  withReadySessionRows,
  type SessionRowReadView,
  type SessionRowPreparationOptions,
  type SessionRowSelectionPreparationOptions,
} from "./session-row-prepared-read.js";
import * as records from "./session-row-projection-record.js";
import {
  resolveIncognitoSessionStoreKey,
  selectStoredSessionLineage,
} from "./session-store-key.js";
import type { SessionChildLink } from "./session-utils-core.js";
import { projectGatewaySessionRunState } from "./session-utils-display.js";
import {
  projectSessionRowChildLinks,
  reuseSessionRowChildLinks,
} from "./session-utils-projection.js";

const MAX_LINKED_ANCESTOR_CANDIDATES = 512;

type ProjectedChildLinks = NonNullable<
  records.MaterializedRow["materialized"]["source"]["childLinks"]
>;
type ProjectedChildLink = ProjectedChildLinks[number];

const byChildKey = (a: { key: string }, b: { key: string }) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
const residentChildLink = (row: records.EntryRow) => ({
  key: row.key,
  entry: row.entry,
  agentId: row.agentId,
  storePath: row.storeTarget.storePath,
});

/**
 * Resident child links of each parent reference, sorted by key. `put` and `remove` record the
 * changed child's slot and the next read publishes one patched copy, so refreshing a wide parent
 * neither rebuilds, sorts nor compares its children. Only references with indexed children are
 * kept; a list builds lazily on first read and drops when a child joins or leaves.
 */
export function createSessionRowChildLinkOrder(owner: {
  rows: ReadonlyMap<string, records.Row>;
  byParent: ReadonlyMap<string, ReadonlySet<string>>;
  referenced: (reference: string) => records.Row | undefined;
}) {
  const lists = new Map<
    string,
    { links: readonly ProjectedChildLink[]; changed?: Map<number, records.EntryRow> }
  >();
  // Global and unknown rows own a logical and a physical reference; keep their merged list.
  const merged = new Map<
    string,
    { inputs: readonly (readonly ProjectedChildLink[])[]; links: ProjectedChildLinks }
  >();
  const slot = (links: readonly ProjectedChildLink[], row: records.Row) => {
    let low = 0;
    let high = links.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (links[mid]!.key < row.key) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    for (let index = low; index < links.length && links[index]!.key === row.key; index++) {
      const link = links[index]!;
      if (link.agentId === row.agentId && link.storePath === row.storeTarget.storePath) {
        return index;
      }
    }
    return -1;
  };
  function current(
    ref: string,
    children: Iterable<string>,
    previous: ProjectedChildLinks | undefined,
  ): readonly ProjectedChildLink[] {
    const list = lists.get(ref);
    if (!list) {
      const resident = [];
      for (const id of children) {
        const child = owner.rows.get(id);
        if (records.hasEntry(child)) {
          resident.push(residentChildLink(child));
        }
      }
      const links = reuseSessionRowChildLinks(
        projectSessionRowChildLinks(resident.toSorted(byChildKey), previous)!,
        previous,
      );
      lists.set(ref, { links });
      return links;
    }
    if (list.changed) {
      let patched: ProjectedChildLink[] | undefined;
      for (const [index, child] of list.changed) {
        const retained = list.links[index]!;
        const link = projectSessionRowChildLinks([residentChildLink(child)], [retained])![0]!;
        if (link !== retained) {
          patched ??= list.links.slice();
          patched[index] = link;
        }
      }
      list.links = patched ?? list.links;
      list.changed = undefined;
    }
    return list.links;
  }
  return {
    /** Current resident child links of `row`, reusing `previous` when they are the same. */
    read(row: records.Row, previous: ProjectedChildLinks | undefined): ProjectedChildLinks {
      const inputs = records.parentReferences(row).flatMap((ref) => {
        const children = owner.byParent.get(ref);
        return children?.size && owner.referenced(ref) === row
          ? [current(ref, children, previous)]
          : [];
      });
      if (inputs.length < 2) {
        return inputs[0] ?? reuseSessionRowChildLinks([], previous);
      }
      const id = records.identity(row);
      const cached = merged.get(id);
      if (cached?.inputs.every((links, index) => links === inputs[index])) {
        return cached.links;
      }
      const links = reuseSessionRowChildLinks(
        [
          ...new Map(
            inputs.flat().map((link) => [`${link.agentId}\0${link.storePath}\0${link.key}`, link]),
          ).values(),
        ].toSorted(byChildKey),
        previous,
      );
      merged.set(id, { inputs, links });
      return links;
    },
    /** Records one row replacement (`next` undefined on removal) in its parents' lists. */
    update(previous: records.Row | undefined, next: records.Row | undefined) {
      for (const ref of previous?.parents ?? []) {
        const list = lists.get(ref);
        if (!list) {
          continue;
        }
        const index = records.hasEntry(next) && next.parents.has(ref) ? slot(list.links, next) : -1;
        if (index < 0 || !records.hasEntry(next)) {
          lists.delete(ref);
        } else {
          (list.changed ??= new Map()).set(index, next);
        }
      }
      for (const ref of next?.parents ?? []) {
        if (!previous?.parents.has(ref) || !previous.entry) {
          lists.delete(ref);
        }
      }
      if (previous && !next) {
        merged.delete(records.identity(previous));
      }
    },
    clear() {
      lists.clear();
      merged.clear();
    },
  };
}

type LinkedRowReadState = {
  revision: number;
  membershipRevision: number;
  dirty: boolean;
  runLinkRevision: number;
  relinks: readonly string[];
};

export function createSessionRowRelationReads(owner: {
  env: NodeJS.ProcessEnv;
  inOwnerContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
  isReady: () => boolean;
  assertCurrent: () => void;
  preparedContext: () => SessionRowReadView["state"]["rowContext"] | undefined;
  lookup: (query: records.Lookup) => records.Row | undefined;
  config: () => records.Inputs["cfg"];
  rows: ReadonlyMap<string, records.Row>;
  byParent: ReadonlyMap<string, Set<string>>;
  dirty: ReadonlySet<string>;
  storePaths: () => Iterable<string>;
  matchStoredKey: (storePath: string, key: string) => readonly records.Row[];
  pendingMetadata: ReadonlySet<string>;
  referenced: (reference: string) => records.Row | undefined;
  readEntry: (row: records.Row) => records.Row["storedEntry"];
  acquireEntry: (row: records.Row, entry: records.Row["storedEntry"]) => records.Row | undefined;
  childLinkOrder: ReturnType<typeof createSessionRowChildLinkOrder>;
}) {
  function* pendingLinkedDescendants(
    targets: readonly records.Lookup[],
    context: SessionRowReadView["state"]["rowContext"],
    activeRelinks: readonly string[],
    membership: { ready: (storePath: string, key: string) => boolean },
  ) {
    let pendingChildren: Map<records.Row, string[]> | undefined;
    for (const id of activeRelinks) {
      const row = owner.rows.get(id);
      const entry = row?.sharingEntry;
      if (!row || !entry) {
        continue;
      }
      for (const ref of records.readSessionRowParents(
        row,
        entry,
        owner.config(),
        context,
        owner.referenced,
      )) {
        const parent = owner.referenced(ref);
        if (parent) {
          pendingChildren ??= new Map();
          const children = pendingChildren.get(parent) ?? [];
          children.push(id);
          pendingChildren.set(parent, children);
        }
      }
    }
    const visited = new Set<records.Row>();
    for (const target of targets) {
      const row = owner.lookup(target);
      if (row) {
        visited.add(row);
      }
    }
    for (const row of visited) {
      const indexed = records.dependents(row, owner.byParent, owner.referenced);
      const pending = pendingChildren?.get(row);
      for (const id of pending ? [...indexed, ...pending] : indexed) {
        const child = owner.rows.get(id);
        if (!child || visited.has(child)) {
          continue;
        }
        visited.add(child);
        const storePath = child.storeTarget.storePath;
        if (
          records.hasPendingSessionRowMetadata(child) ||
          !membership.ready(storePath, child.key)
        ) {
          yield { agentId: child.agentId, key: child.key, storePath };
        }
      }
    }
  }

  function* pendingLinkedAncestors(
    targets: readonly records.Lookup[],
    context: SessionRowReadView["state"]["rowContext"],
    activeRelinks: readonly string[],
    membershipKeys: readonly [string, ReadonlySet<string>][],
  ) {
    const selected = new Set<records.Row>();
    for (const target of targets) {
      const row = owner.lookup(target);
      if (row) {
        selected.add(row);
      }
    }
    if (!selected.size) {
      return;
    }

    const relinks = new Set(activeRelinks);
    const preparedRelinks = new Map<records.Row, ReadonlySet<string>>();
    const readRelink = (row: records.Row) => {
      if (!row.sharingEntry) {
        return undefined;
      }
      let parents = preparedRelinks.get(row);
      if (!parents) {
        parents = records.readSessionRowParents(
          row,
          row.sharingEntry,
          owner.config(),
          context,
          owner.referenced,
        );
        preparedRelinks.set(row, parents);
      }
      return parents;
    };
    const candidates = new Set<records.Row>();
    for (const id of owner.pendingMetadata) {
      const row = owner.rows.get(id);
      if (row) {
        candidates.add(row);
      }
    }
    for (const [storePath, keys] of membershipKeys) {
      for (const key of keys) {
        for (const row of owner.matchStoredKey(storePath, key)) {
          candidates.add(row);
        }
      }
    }
    const reachability = new Map<records.Row, boolean>();
    const reachesSelection = (candidate: records.Row) => {
      const known = reachability.get(candidate);
      if (known !== undefined) {
        return known;
      }
      const visited = new Map<records.Row, records.Row | undefined>([[candidate, undefined]]);
      for (const row of visited.keys()) {
        const published = row.parents;
        const unpublished =
          relinks.size && relinks.has(records.identity(row)) ? readRelink(row) : undefined;
        for (const refs of unpublished && unpublished !== published
          ? [published, unpublished]
          : [published]) {
          for (const ref of refs) {
            const parent = owner.referenced(ref);
            if (!parent) {
              continue;
            }
            const reachable = reachability.get(parent);
            if (reachable || selected.has(parent)) {
              for (let path: records.Row | undefined = row; path; path = visited.get(path)) {
                reachability.set(path, true);
              }
              return true;
            }
            if (reachable === undefined && !visited.has(parent)) {
              visited.set(parent, row);
            }
          }
        }
      }
      for (const row of visited.keys()) {
        reachability.set(row, false);
      }
      return false;
    };
    for (const row of candidates) {
      if (!selected.has(row) && reachesSelection(row)) {
        yield { agentId: row.agentId, key: row.key, storePath: row.storeTarget.storePath };
      }
    }
  }

  return {
    pendingLinkedRows(
      this: void,
      targets: readonly records.Lookup[],
      context: SessionRowReadView["state"]["rowContext"],
      activeRelinks: readonly string[],
      dirty: boolean,
      membership: {
        readonly needsPreparation: boolean;
        ready: (storePath: string, key: string) => boolean;
        pendingKeys: (storePath: string) => ReadonlySet<string> | undefined;
      },
    ) {
      if (
        !targets.length ||
        (!owner.byParent.size && !activeRelinks.length) ||
        (!dirty && !membership.needsPreparation)
      ) {
        return [];
      }
      let count = owner.pendingMetadata.size;
      const membershipKeys: [string, ReadonlySet<string>][] = [];
      for (const storePath of owner.storePaths()) {
        const keys = membership.pendingKeys(storePath);
        if (!keys) {
          count = Infinity;
          break;
        }
        count += keys.size;
        if (count > MAX_LINKED_ANCESTOR_CANDIDATES) {
          break;
        }
        if (keys.size) {
          membershipKeys.push([storePath, keys]);
        }
      }
      if (count > MAX_LINKED_ANCESTOR_CANDIDATES) {
        return pendingLinkedDescendants(targets, context, activeRelinks, membership);
      }
      return count ? pendingLinkedAncestors(targets, context, activeRelinks, membershipKeys) : [];
    },
    readPreparedSpawnedBy(
      this: void,
      query: records.Lookup,
      readIncognitoRow?: () => records.Row | undefined,
    ): string | undefined {
      if (!owner.isReady()) {
        return undefined;
      }
      const memory = getSessionActorStorageBinding({});
      return owner.inOwnerContext(() => {
        const { key, value: entry } = selectStoredSessionLineage({
          cfg: owner.config(),
          agentId: query.agentId,
          sessionKey: query.key,
          read: (agentId, storedKey) => {
            if (!isIncognitoSessionKey(storedKey)) {
              const row = owner.lookup({ ...query, agentId, key: storedKey });
              return row?.key === storedKey ? row.sharingEntry : undefined;
            }
            // A lazy lifecycle event belongs to the captured occurrence. Never
            // resolve a missing or retired sender to the next session at this key.
            if (readIncognitoRow) {
              const row = readIncognitoRow();
              return row?.privateSource && row.agentId === agentId && row.key === storedKey
                ? row.privateSource.readEntry?.()
                : undefined;
            }
            const selected = captureSessionActorStorageOwner(
              { agentId, sessionKey: storedKey, sessionActor: memory, env: owner.env },
              memory?.authority ?? {
                assertCurrent: owner.assertCurrent,
                authorize: owner.assertCurrent,
              },
            );
            return selected?.owner?.readSession(storedKey, selected.authority)?.entry;
          },
        });
        if (!entry) {
          return undefined;
        }
        const rowContext = owner.preparedContext();
        return (
          (rowContext
            ? projectGatewaySessionRunState({ key, now: Date.now(), rowContext }).subagent
                ?.ownerSessionKey
            : undefined) || entry.spawnedBy
        );
      });
    },
    readSourceEntry(this: void, row: records.Row, key: string, residentOnly = false) {
      const source = owner.referenced(
        records.parentReference(
          owner.config(),
          key,
          row.agentId,
          row.storeTarget.storePath,
          owner.referenced,
        ),
      );
      return (
        source &&
        (!residentOnly &&
        !source.retainedDatabaseFacts &&
        source.unresolvedDatabaseFacts !== "category" &&
        owner.dirty.has(records.identity(source))
          ? owner.readEntry(source)
          : source.storedEntry)
      );
    },
    readChildLinks(this: void, row: records.Row, residentOnly = false): ProjectedChildLinks {
      const previous = row.materialized?.source.childLinks;
      if (residentOnly) {
        return owner.childLinkOrder.read(row, previous);
      }
      // Private and incognito reads load dirty children from the database instead.
      const links: SessionChildLink[] = [];
      // Copy: acquiring a dirty child can reindex it under this parent.
      for (const child of Array.from(records.dependents(row, owner.byParent))) {
        let value = owner.rows.get(child);
        if (
          value &&
          !value.retainedDatabaseFacts &&
          value.unresolvedDatabaseFacts !== "category" &&
          owner.dirty.has(child)
        ) {
          value = owner.acquireEntry(value, owner.readEntry(value));
        }
        if (
          records.hasEntry(value) &&
          [...value.parents].some((ref) => owner.referenced(ref) === row)
        ) {
          links.push(residentChildLink(value));
        }
      }
      return reuseSessionRowChildLinks(
        projectSessionRowChildLinks(links.toSorted(byChildKey), previous)!,
        previous,
      );
    },
  };
}

function readSessionRowAncestors<T extends records.Row>(
  record: records.Row,
  owner: {
    cfg: records.Inputs["cfg"];
    context: SessionRowReadView["state"]["rowContext"];
    referenced: (reference: string) => records.Row | undefined;
    prepare: (row: records.Row) => T | undefined;
  },
): T[] | undefined {
  const seen = new Set([records.identity(record)]);
  const pending = [record];
  const ancestors: T[] = [];
  for (const child of pending) {
    const parents = new Set(child.parents);
    const sidebarParent = child.sharingEntry?.$sidebarParentKey;
    if (sidebarParent) {
      parents.add(
        records.parentReference(
          owner.cfg,
          sidebarParent,
          child.agentId,
          child.storeTarget.storePath,
          owner.referenced,
        ),
      );
    }
    const requesterKeysByAgent = new Map<string, Set<string>>();
    for (const run of owner.context.subagentRunsByChildSessionKey.get(child.key) ?? []) {
      const agentId = run.requesterAgentId ?? child.agentId;
      const storePath = agentId === child.agentId ? child.storeTarget.storePath : undefined;
      let requesterKeys = requesterKeysByAgent.get(agentId);
      if (!requesterKeys) {
        requesterKeys = new Set();
        requesterKeysByAgent.set(agentId, requesterKeys);
      }
      for (const key of [run.requesterSessionKey, run.swarmRequesterSessionKey]) {
        if (!key || requesterKeys.has(key)) {
          continue;
        }
        requesterKeys.add(key);
        parents.add(records.parentReference(owner.cfg, key, agentId, storePath, owner.referenced));
      }
    }
    for (const ref of parents) {
      const parent = owner.referenced(ref);
      if (!parent) {
        return undefined;
      }
      if (seen.has(records.identity(parent))) {
        continue;
      }
      if (ancestors.length === 64) {
        return undefined;
      }
      seen.add(records.identity(parent));
      const prepared = owner.prepare(parent);
      if (!prepared) {
        return undefined;
      }
      ancestors.push(prepared);
      pending.push(prepared);
    }
  }
  return ancestors;
}

export function createSessionRowAncestorReads(owner: {
  state: () => {
    cfg: records.Inputs["cfg"];
    context: SessionRowReadView["state"]["rowContext"];
  };
  referenced: (reference: string) => records.Row | undefined;
  lookup: (query: records.Lookup) => records.Row | undefined;
  linkedReadState: () => LinkedRowReadState;
  pendingLinkedRows: (
    queries: readonly records.Lookup[],
    state: LinkedRowReadState,
  ) => Iterable<records.Lookup>;
  prepareExactRows: (
    queries: readonly records.Lookup[],
    fromSelection?: boolean,
    selectedRows?: readonly (records.Row | undefined)[],
    prepared?: Map<string, number>,
  ) => Promise<void> | undefined;
  prepareSelection: (
    options?: SessionRowSelectionPreparationOptions,
    exactRows?: readonly (records.Row | undefined)[],
  ) => Promise<void> | undefined;
  retainExactPreparation: () => () => void;
  retainMaterializedRows: () => { update: (ids: readonly string[]) => void; release: () => void };
  describe: SessionRowReadView["describe"];
  inOwnerContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
  placementFacts: ReturnType<typeof createSessionRowPlacementProjection>;
  membership: {
    prepare: () => Promise<void>;
    needsPreparation: (queries: readonly records.Lookup[]) => boolean;
    readonly published: boolean;
  };
  isActive: () => boolean;
  projection: () => SessionRowReadView & {
    isCurrent(row: records.Row): boolean;
    getPolicyConfig(): records.Inputs["cfg"];
  };
}) {
  function readAncestors(query: records.Lookup): records.Lookup[] {
    const row = owner.lookup(query);
    if (!row) {
      return [];
    }
    const parents = readSessionRowAncestors(row, {
      ...owner.state(),
      referenced: owner.referenced,
      prepare: (parent) => parent,
    });
    return (
      parents?.map(({ key, agentId, storeTarget }) => ({
        key,
        agentId,
        storePath: storeTarget.storePath,
      })) ?? []
    );
  }
  return {
    ancestorRows: (record: records.MaterializedRow, read?: SessionRowReadView) =>
      readSessionRowAncestors(record, {
        ...owner.state(),
        referenced: owner.referenced,
        prepare: (row) =>
          records.hasEntry(row) &&
          owner.placementFacts.isPrepared(row.entry.sessionId) &&
          !owner.membership.needsPreparation([{ ...row, storePath: row.storeTarget.storePath }])
            ? (read ?? owner).describe({ ...row, storePath: row.storeTarget.storePath }, row)
            : undefined,
      }),
    withPreparedExactRows: async function withPreparedExactRows<T>(
      queries: (config: records.Inputs["cfg"]) => readonly records.Lookup[],
      consume: (read: SessionRowReadView) => T,
      options?: SessionRowPreparationOptions,
    ): Promise<T> {
      const includeLinked = typeof options?.selection === "object" && options.selection.scope;
      let linkedRead:
        | {
            cfg: records.Inputs["cfg"];
            state: LinkedRowReadState;
            targets: readonly records.Lookup[];
            linked: readonly records.Lookup[];
          }
        | undefined;
      const selected =
        options?.includeAncestors || includeLinked
          ? (config: records.Inputs["cfg"]) => {
              const targets = queries(config);
              return owner.inOwnerContext(() => {
                const rows = options?.includeAncestors
                  ? [...targets, ...targets.flatMap(readAncestors)]
                  : targets;
                if (!includeLinked) {
                  return rows;
                }
                const state = owner.linkedReadState();
                if (
                  !linkedRead ||
                  linkedRead.cfg !== config ||
                  linkedRead.state.revision !== state.revision ||
                  linkedRead.state.membershipRevision !== state.membershipRevision ||
                  linkedRead.state.dirty !== state.dirty ||
                  linkedRead.state.runLinkRevision !== state.runLinkRevision ||
                  linkedRead.state.relinks.length !== state.relinks.length ||
                  state.relinks.some((id, index) => id !== linkedRead!.state.relinks[index]) ||
                  linkedRead.targets.length !== rows.length ||
                  rows.some(({ agentId, key, storePath }, index) => {
                    const previous = linkedRead!.targets[index]!;
                    return (
                      agentId !== previous.agentId ||
                      key !== previous.key ||
                      storePath !== previous.storePath
                    );
                  })
                ) {
                  linkedRead = {
                    cfg: config,
                    state,
                    targets: rows.map((row) => ({ ...row })),
                    linked: [...owner.pendingLinkedRows(rows, state)],
                  };
                }
                return linkedRead.linked.length ? [...rows, ...linkedRead.linked] : rows;
              });
            }
          : queries;
      const materializedRows = options?.metadataOnly ? undefined : owner.retainMaterializedRows();
      const releaseExactPreparation = owner.retainExactPreparation();
      let membershipPrepared = false;
      const preparedRows = new Map<string, number>();
      const preparedPending = new Set<string>();
      try {
        while (owner.isActive()) {
          try {
            return await owner.placementFacts.withPreparedRows<T>(
              owner.projection(),
              owner.isActive,
              owner.lookup,
              selected,
              (targets, selectedRows) => {
                materializedRows?.update(
                  targets.flatMap((query, index) => {
                    if (
                      !options?.selection &&
                      resolveIncognitoSessionStoreKey(owner.state().cfg, query.agentId, query.key)
                    ) {
                      return [];
                    }
                    const row = selectedRows[index];
                    return row ? [records.identity(row)] : [];
                  }),
                );
                if (
                  !membershipPrepared &&
                  !options?.committedAccess &&
                  owner.membership.needsPreparation(targets)
                ) {
                  membershipPrepared = true;
                  return awaitSessionProjectionPreparation(
                    owner.membership.prepare(),
                    () => !owner.membership.published,
                  );
                }
                if (options?.metadataOnly) {
                  return owner.prepareSelection({ metadataOnly: true }, selectedRows);
                }
                return owner.prepareExactRows(
                  targets,
                  Boolean(options?.selection),
                  selectedRows,
                  preparedRows,
                );
              },
              consume,
              options?.selection
                ? () =>
                    owner.prepareSelection(
                      typeof options.selection === "object" ? options.selection : undefined,
                    )
                : undefined,
              options?.metadataOnly,
            );
          } catch (error) {
            if (!(error instanceof SessionRowFactsPending)) {
              throw error;
            }
            const pending = error.queries.map((query) =>
              JSON.stringify([query.agentId, query.storePath, query.key]),
            );
            if (pending.some((key) => preparedPending.has(key))) {
              throw sessionProjectionNotReady();
            }
            pending.forEach((key) => preparedPending.add(key));
            await withReadySessionRows(
              { withPreparedExactRows },
              () => error.queries,
              () => undefined,
            );
          }
        }
        throw new Error("Session row projection is no longer active");
      } finally {
        releaseExactPreparation();
        materializedRows?.release();
      }
    },
  };
}

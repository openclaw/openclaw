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
import { reuseSessionRowChildLinks } from "./session-utils-projection.js";

const MAX_LINKED_ANCESTOR_CANDIDATES = 512;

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
    readPreparedSpawnedBy(this: void, query: records.Lookup): string | undefined {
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
    readChildLinks(this: void, row: records.Row, residentOnly = false) {
      const children = records.dependents(
        row,
        owner.byParent,
        residentOnly ? owner.referenced : undefined,
      );
      const links: SessionChildLink[] = [];
      for (const child of residentOnly ? children : [...children]) {
        let value = owner.rows.get(child);
        if (
          value &&
          !residentOnly &&
          !value.retainedDatabaseFacts &&
          value.unresolvedDatabaseFacts !== "category" &&
          owner.dirty.has(child)
        ) {
          value = owner.acquireEntry(value, owner.readEntry(value));
        }
        if (
          value?.entry &&
          (residentOnly || [...value.parents].some((ref) => owner.referenced(ref) === row))
        ) {
          links.push({
            key: value.key,
            entry: value.entry,
            agentId: value.agentId,
            storePath: value.storeTarget.storePath,
          });
        }
      }
      links.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      return reuseSessionRowChildLinks(links, row.materialized?.source.childLinks);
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
  retainArchiveRows: () => { update: (ids: readonly string[]) => void; release: () => void };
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
      const archivedRows = options?.metadataOnly ? undefined : owner.retainArchiveRows();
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
                archivedRows?.update(
                  targets.flatMap((query, index) => {
                    if (
                      !options?.selection &&
                      resolveIncognitoSessionStoreKey(owner.state().cfg, query.agentId, query.key)
                    ) {
                      return [];
                    }
                    const row = selectedRows[index];
                    return row?.entry?.archivedAt !== undefined ? [records.identity(row)] : [];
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
        archivedRows?.release();
      }
    },
  };
}

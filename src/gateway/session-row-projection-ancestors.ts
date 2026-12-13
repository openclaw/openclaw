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

/** Materialization reads current physical relations from the projection's existing indexes. */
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
  pendingLinks: ReadonlySet<string>;
  referenced: (reference: string) => records.Row | undefined;
  readEntry: (row: records.Row) => records.Row["storedEntry"];
  acquireEntry: (row: records.Row, entry: records.Row["storedEntry"]) => records.Row | undefined;
}) {
  return {
    *pendingLinkedRows(
      this: void,
      targets: readonly records.Lookup[],
      context: SessionRowReadView["state"]["rowContext"],
      membership: {
        readonly needsPreparation: boolean;
        ready: (storePath: string, key: string) => boolean;
      },
    ) {
      if (
        !targets.length ||
        (!owner.byParent.size && !owner.pendingLinks.size) ||
        (!owner.dirty.size && !membership.needsPreparation)
      ) {
        return;
      }
      let pendingChildren: Map<records.Row, records.Row[]> | undefined;
      for (const id of owner.pendingLinks) {
        const row = owner.dirty.has(id) ? owner.rows.get(id) : undefined;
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
            children.push(row);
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
        const indexed = Array.from(
          records.dependents(row, owner.byParent, owner.referenced),
          (id) => owner.rows.get(id),
        );
        const pending = pendingChildren?.get(row);
        for (const child of pending ? indexed.concat(pending) : indexed) {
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
      // For resident reads, resolve each indexed parent once for all its children.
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
      // Keyed child refreshes reorder the parent index; presentation must stay stable.
      links.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      return reuseSessionRowChildLinks(links, row.materialized?.source.childLinks);
    },
  };
}

/** Follow the projection's physical lineage and aggregate owners without a roster scan. */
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
    for (const run of owner.context.subagentRunsByChildSessionKey.get(child.key) ?? []) {
      // Requester rollups and collector summaries can belong to different controllers.
      for (const key of [run.requesterSessionKey, run.swarmRequesterSessionKey]) {
        if (key) {
          const agentId = run.requesterAgentId ?? child.agentId;
          parents.add(
            records.parentReference(
              owner.cfg,
              key,
              agentId,
              agentId === child.agentId ? child.storeTarget.storePath : undefined,
              owner.referenced,
            ),
          );
        }
      }
    }
    for (const ref of parents) {
      const parent = owner.referenced(ref);
      // A missing intermediary can still have registry-owned ancestors and rollups.
      if (!parent) {
        return undefined;
      }
      if (seen.has(records.identity(parent))) {
        continue;
      }
      // Omission makes clients refresh rather than accepting a partial tree.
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

/** Exact event frames prepare the same bounded lineage later projected for each recipient. */
export function createSessionRowAncestorReads(owner: {
  state: () => {
    cfg: records.Inputs["cfg"];
    context: SessionRowReadView["state"]["rowContext"];
  };
  referenced: (reference: string) => records.Row | undefined;
  lookup: (query: records.Lookup) => records.Row | undefined;
  pendingLinkedRows: (queries: readonly records.Lookup[]) => Iterable<records.Lookup>;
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
      const selected =
        options?.includeAncestors || includeLinked
          ? (config: records.Inputs["cfg"]) => {
              const targets = queries(config);
              return owner.inOwnerContext(() => {
                const rows = options?.includeAncestors
                  ? [...targets, ...targets.flatMap(readAncestors)]
                  : targets;
                return includeLinked ? [...rows, ...owner.pendingLinkedRows(rows)] : rows;
              });
            }
          : queries;
      const archivedRows = options?.metadataOnly ? undefined : owner.retainArchiveRows();
      // Reserve priority before topology can release both this request and a bulk drain.
      const releaseExactPreparation = owner.retainExactPreparation();
      // Await each preparation once, then serve what is published; later writes reach the
      // next request.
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
              // These rows were prepared once and still have no published facts.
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

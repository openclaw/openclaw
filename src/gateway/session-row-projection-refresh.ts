import { WorkerTaskError } from "@openclaw/worker-runtime";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  DEFAULT_WORKER_PENDING_TASKS,
} from "../infra/worker-task-capacity.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { yieldSessionListWork } from "./session-projection-work.js";
import { withSessionRowDatabaseFacts } from "./session-row-database-facts.js";
import type { SessionRowSelectionPreparationOptions } from "./session-row-prepared-read.js";
import { isColdArchivedSessionRow as isCold } from "./session-row-projection-archive.js";
import { createSessionRowMaterializer } from "./session-row-projection-materialize.js";
import * as records from "./session-row-projection-record.js";
import { owesSessionRowTranscriptFacts } from "./session-row-transcript-preview.js";
import { resolveIncognitoSessionStoreKey } from "./session-store-key.js";

type MaterializationOwner = Parameters<typeof createSessionRowMaterializer>[0];
type ExactRowPreparation = { completion: Deferred; store: string; bytes: number };
type SelectionScope = { agentId?: string; paths: ReadonlyMap<string, number> };
const MAX_CONCURRENT_EXACT_ROW_READS = 2;
const MAX_PENDING_EXACT_ROWS = DEFAULT_WORKER_PENDING_TASKS * MAX_SESSION_ROW_FACTS_KEYS;

function exactRowInputBytes(id: string) {
  return 6 * id.length + 3;
}

export function createSessionRowRefresh(
  owner: Omit<MaterializationOwner, "isActive"> & {
    state: () => {
      cfg: records.Inputs["cfg"];
      stores: ReadonlyMap<string, records.SessionRowStore>;
      disposed: boolean;
      topologyDirty: boolean;
      registryPrepared: boolean;
    };
    env: NodeJS.ProcessEnv;
    runAsOwner: <T>(operation: () => T) => T;
    lookup: (query: records.Lookup) => records.Row | undefined;
    prepareRegistryFacts: () => Promise<void> | undefined;
    topology: () => Promise<void>;
    byKey: ReadonlyMap<string, ReadonlySet<string>>;
    selectScope: (
      options: NonNullable<SessionRowSelectionPreparationOptions["scope"]>,
    ) => SelectionScope;
    catalog: { needsInitialRead: boolean; isRefreshing: boolean; refresh: () => Promise<unknown> };
    placementFacts: { prepare: () => Promise<void>; needsPreparation: boolean };
    membership: {
      prepare: () => Promise<void>;
      needsPreparation: boolean;
      needsPreparationIn: (paths: Iterable<string>) => boolean;
      needsPreparationFor: <T>(
        candidates: Iterable<T>,
        resolve: (candidate: T) => records.Row | undefined,
      ) => boolean;
    };
    metadataReady: () => boolean;
    configRefresh: () => boolean;
  },
) {
  const materializer = createSessionRowMaterializer({
    ...owner,
    isActive: () => !owner.state().disposed,
  });
  const exactReads = new Map<string, ExactRowPreparation>();
  const queuedExactReads = new Map<string, ExactRowPreparation>();
  const bulkReads = new Map<string, Promise<void>>();
  let activeExactReads = 0;
  let exactReadBytes = 0;
  let exactPreparations = 0;
  let exactPreparationsIdle: Deferred | undefined;
  const selectionPreparations = new Map<string, Promise<void>>();
  let refreshing: Promise<void> | undefined;
  function owesTranscriptFacts(row: records.Row) {
    const facts = row.retainedDatabaseFacts;
    return Boolean(
      facts && !isIncognitoSessionKey(row.key) && owesSessionRowTranscriptFacts(facts),
    );
  }
  function releaseExactRead(id: string, read: ExactRowPreparation) {
    exactReads.delete(id);
    exactReadBytes -= read.bytes;
  }
  async function readExactBatch(batch: Map<string, ExactRowPreparation>) {
    try {
      if (!owner.state().disposed) {
        const selected = new Set(
          [...batch.keys()].filter((id) => {
            const row = owner.rows.get(id);
            return row && (owner.dirty.has(id) || !records.ready(row) || owesTranscriptFacts(row));
          }),
        );
        if (selected.size > 0) {
          for (const id of selected) {
            const row = owner.rows.get(id)!;
            if (row.pendingDatabaseFacts && owesTranscriptFacts(row)) {
              row.pendingDatabaseFacts = undefined;
              owner.dirty.add(id);
            }
          }
          await owner.runAsOwner(() => readRows(selected, { materializeCold: true }));
          for (;;) {
            for (const [id, read] of batch) {
              if (!owner.rows.get(id)?.pendingDatabaseFacts) {
                releaseExactRead(id, read);
                batch.delete(id);
                read.completion.resolve();
              }
            }
            await yieldSessionListWork();
            const state = owner.state();
            if (
              state.disposed ||
              state.topologyDirty ||
              !state.registryPrepared ||
              owner.catalog.needsInitialRead ||
              owner.placementFacts.needsPreparation ||
              owner.membership.needsPreparation ||
              !owner.runAsOwner(() => materializer.refreshPending([...batch.keys()]))
            ) {
              break;
            }
          }
        }
      }
      for (const read of batch.values()) {
        read.completion.resolve();
      }
    } catch (error) {
      for (const read of batch.values()) {
        read.completion.reject(error);
      }
    } finally {
      for (const [id, read] of batch) {
        releaseExactRead(id, read);
      }
      activeExactReads--;
      queueMicrotask(dispatchExactReads);
    }
  }
  function dispatchExactReads() {
    while (activeExactReads < MAX_CONCURRENT_EXACT_ROW_READS && queuedExactReads.size > 0) {
      const batch = new Map<string, ExactRowPreparation>();
      let store: string | undefined;
      for (const [id, read] of queuedExactReads) {
        if (batch.size === MAX_SESSION_ROW_FACTS_KEYS || (store && store !== read.store)) {
          break;
        }
        store = read.store;
        batch.set(id, read);
        queuedExactReads.delete(id);
      }
      activeExactReads++;
      void readExactBatch(batch);
    }
  }
  function prepareExactRows(
    queries: readonly records.Lookup[],
    fromSelection = false,
    selectedRows?: readonly (records.Row | undefined)[],
    prepared?: Map<string, number>,
  ): Promise<void> | undefined {
    const { cfg, disposed } = owner.state();
    if (disposed) {
      return undefined;
    }
    const selected = new Set<string>();
    let inputBytes = 0;
    for (let index = 0; index < queries.length; index++) {
      const query = queries[index]!;
      if (!fromSelection && resolveIncognitoSessionStoreKey(cfg, query.agentId, query.key)) {
        continue;
      }
      const row = selectedRows ? selectedRows[index] : owner.lookup(query);
      if (!row) {
        continue;
      }
      const id = records.identity(row);
      if (
        (!owner.dirty.has(id) &&
          records.ready(row) &&
          (!owesTranscriptFacts(row) || prepared?.has(id))) ||
        selected.has(id) ||
        (records.ready(row) &&
          prepared?.has(id) &&
          prepared.get(id) !== row.databaseFactsRevision &&
          rowNeedsDatabaseRead(row))
      ) {
        continue;
      }
      const bytes = exactRowInputBytes(id);
      if (
        fromSelection &&
        selected.size > 0 &&
        (selected.size >= MAX_PENDING_EXACT_ROWS / MAX_CONCURRENT_EXACT_ROW_READS ||
          inputBytes + bytes > DEFAULT_WORKER_PENDING_BYTES / MAX_CONCURRENT_EXACT_ROW_READS)
      ) {
        break;
      }
      selected.add(id);
      inputBytes += bytes;
    }
    if (!selected.size) {
      return undefined;
    }
    const reads = new Set<Promise<void>>();
    let joinedBulk = false;
    const missing: string[] = [];
    let bytes = 0;
    for (const id of selected) {
      const bulk = bulkReads.get(id);
      const exact = exactReads.get(id);
      if (exact) {
        reads.add(exact.completion.promise);
      }
      if (bulk) {
        reads.add(bulk);
        joinedBulk = true;
      } else {
        prepared?.set(id, owner.rows.get(id)!.databaseFactsRevision);
        if (!exact) {
          missing.push(id);
          bytes += exactRowInputBytes(id);
        }
      }
    }
    if (
      exactReads.size + missing.length > MAX_PENDING_EXACT_ROWS ||
      exactReadBytes + bytes > DEFAULT_WORKER_PENDING_BYTES
    ) {
      throw new WorkerTaskError("Session row preparation capacity reached", "overloaded");
    }
    missing.sort();
    for (const id of missing) {
      const row = owner.rows.get(id)!;
      const read: ExactRowPreparation = {
        completion: createDeferredCore(),
        store: `${row.storeTarget.agentId}\0${row.storeTarget.storePath}`,
        bytes: exactRowInputBytes(id),
      };
      exactReads.set(id, read);
      queuedExactReads.set(id, read);
      reads.add(read.completion.promise);
      exactReadBytes += read.bytes;
    }
    for (const id of selected) {
      if (!isCold(owner.rows.get(id)!)) {
        owner.dirty.add(id);
      }
    }
    queueMicrotask(dispatchExactReads);
    return Promise.all(reads).then(() =>
      joinedBulk && !fromSelection
        ? prepareExactRows(queries, false, undefined, prepared)
        : undefined,
    );
  }
  function readRows(
    selected: ReadonlySet<string>,
    options: { materializeCold?: boolean; materialize?: boolean } = {},
  ) {
    return withSessionRowDatabaseFacts(
      {
        rows: owner.rows,
        stores: owner.state().stores,
        dirty: owner.dirty,
        selected,
        isActive: () => !owner.state().disposed,
        prepareRegistryFacts: owner.prepareRegistryFacts,
        cfg: owner.state().cfg,
        env: owner.env,
        transcript: options.materialize !== false,
        reusePreparedArchiveAcp: owner.configRefresh(),
      },
      {
        refreshPending: options.materialize === false ? () => false : materializer.refreshPending,
        accept: (ids, facts) => materializer.accept(ids, facts, options),
      },
    );
  }
  async function readSelectionBatch(selected: ReadonlySet<string>, materialize = true) {
    const read = createDeferredCore();
    for (const id of selected) {
      bulkReads.set(id, read.promise);
    }
    try {
      await readRows(selected, { materialize });
    } finally {
      for (const id of selected) {
        if (bulkReads.get(id) === read.promise) {
          bulkReads.delete(id);
        }
      }
      read.resolve();
    }
  }
  function* logicalIds(keys: NonNullable<SessionRowSelectionPreparationOptions["keys"]>) {
    for (const [agentId, agentKeys] of keys) {
      for (const key of agentKeys) {
        yield* owner.byKey.get(records.logicalSessionRowIdentity(agentId, key)) ?? [];
      }
    }
  }
  function needsSelectionMembership(
    scope: ReturnType<typeof owner.selectScope> | undefined,
    candidateIds?: () => Iterable<string>,
  ) {
    if (scope) {
      return owner.membership.needsPreparationIn(scope.paths.keys());
    }
    return candidateIds
      ? owner.membership.needsPreparationFor(candidateIds(), (id) => owner.rows.get(id))
      : owner.membership.needsPreparation;
  }
  function* selectionDirtyIds(
    scope: ReturnType<typeof owner.selectScope> | undefined,
    candidateIds?: () => Iterable<string>,
  ) {
    for (const id of candidateIds?.() ?? owner.dirty) {
      const row = scope && owner.rows.get(id);
      if (
        !scope ||
        (row &&
          scope.paths.has(row.storeTarget.storePath) &&
          (!scope.agentId || row.agentId === scope.agentId))
      ) {
        yield id;
      }
    }
  }
  async function prepareTopology() {
    await owner.topology();
    if (owner.configRefresh() && owner.rows.size > MAX_SESSION_ROW_FACTS_KEYS) {
      await yieldSessionListWork();
    }
  }
  function reconcileConfigMetadata(id: string) {
    const row = owner.rows.get(id);
    if (
      row?.entryAcquisitionPending !== "config" ||
      !row.storedEntry ||
      row.sharingEntry !== row.storedEntry ||
      row.unresolvedDatabaseFacts
    ) {
      return false;
    }
    const current = owner.acquireEntry(row, row.storedEntry);
    if (current && records.hasCurrentUnmaterializedFacts(current)) {
      owner.dirty.delete(id);
    }
    return true;
  }
  function selectionNeedsPreparation(
    options: SessionRowSelectionPreparationOptions = {},
    exactRows?: readonly (records.Row | undefined)[],
  ) {
    const metadataOnly = options.metadataOnly === true;
    const includeCatalog = !metadataOnly || options.includeCatalog === true;
    const state = owner.state();
    if (state.disposed) {
      return false;
    }
    if (
      state.topologyDirty ||
      !state.registryPrepared ||
      (includeCatalog && owner.catalog.needsInitialRead)
    ) {
      return true;
    }
    if (exactRows) {
      return (
        owner.membership.needsPreparationFor(exactRows, (row) =>
          row?.privateSource ? undefined : row,
        ) ||
        exactRows.some((row) =>
          rowNeedsDatabaseRead(row, metadataOnly, options.prepareArchivedFacts),
        )
      );
    }
    const { keys } = options;
    const candidateIds = keys && (() => logicalIds(keys));
    const scope = options.scope && owner.selectScope(options.scope);
    if (needsSelectionMembership(scope, candidateIds)) {
      return true;
    }
    for (const id of selectionDirtyIds(scope, candidateIds)) {
      if (rowNeedsDatabaseRead(owner.rows.get(id), metadataOnly, options.prepareArchivedFacts)) {
        return true;
      }
    }
    return false;
  }
  function rowNeedsDatabaseRead(
    row: records.Row | undefined,
    metadataOnly = false,
    prepareArchivedFacts = false,
  ) {
    if (metadataOnly || row?.entryAcquisitionPending === "config") {
      return (
        row &&
        !row.privateSource &&
        (!row.storedEntry ||
          records.hasPendingSessionRowMetadata(row) ||
          (prepareArchivedFacts &&
            row.entry?.archivedAt !== undefined &&
            (row.preparedAcpMeta === undefined ||
              row.preparedRuntimeOwnership === undefined ||
              row.hasBoard === undefined)))
      );
    }
    const facts = row?.retainedDatabaseFacts;
    return (
      !records.isPreparedSessionRowDatabaseFacts(facts) ||
      (!records.canRetainSessionRowRuntimeOwnership(facts) && !row?.pendingDatabaseFacts)
    );
  }
  function retainExactPreparation() {
    exactPreparations++;
    exactPreparationsIdle ??= createDeferredCore();
    let retained = true;
    return () => {
      if (!retained) {
        return;
      }
      retained = false;
      if (--exactPreparations === 0) {
        const idle = exactPreparationsIdle;
        exactPreparationsIdle = undefined;
        idle?.resolve();
      }
    };
  }
  function prepareSelection(
    options: SessionRowSelectionPreparationOptions & { yieldForCatalog?: boolean } = {},
    exactRows?: readonly (records.Row | undefined)[],
  ): Promise<void> | undefined {
    const metadataOnly = options.metadataOnly === true;
    const includeCatalog = !metadataOnly || options.includeCatalog === true;
    if (includeCatalog && !owner.state().disposed && !owner.catalog.needsInitialRead) {
      void owner.runAsOwner(() => owner.catalog.refresh());
    }
    if (options.yieldForCatalog && owner.catalog.isRefreshing) {
      return yieldSessionListWork().then(() =>
        prepareSelection({ ...options, yieldForCatalog: false }, exactRows),
      );
    }
    if (!selectionNeedsPreparation(options, exactRows)) {
      if (!owner.state().disposed) {
        owner.prepare();
      }
      return undefined;
    }
    const { keys } = options;
    const exactIds = exactRows?.flatMap((row) => (row ? [records.identity(row)] : []));
    const candidateIds = keys ? () => logicalIds(keys) : exactIds && (() => exactIds);
    const mode = metadataOnly ? (includeCatalog ? "metadata-catalog" : "metadata") : "full";
    const preparationMode = options.prepareArchivedFacts ? `${mode}-archive` : mode;
    const preparationKey = options.scope
      ? JSON.stringify([preparationMode, options.scope.agentId, options.scope.configuredAgentsOnly])
      : preparationMode;
    const selectionPending = !candidateIds && selectionPreparations.get(preparationKey);
    if (selectionPending) {
      return selectionPending;
    }
    const release = retainExactPreparation();
    const preparation = owner.runAsOwner(async () => {
      try {
        const attempted = new Set<string>();
        const held = new Set<Promise<void>>();
        let candidates: Iterator<string> | undefined;
        while (!owner.state().disposed) {
          for (
            let pending = owner.prepareRegistryFacts();
            pending;
            pending = owner.prepareRegistryFacts()
          ) {
            candidates = undefined;
            await pending;
          }
          if (owner.state().topologyDirty) {
            candidates = undefined;
            await prepareTopology();
          }
          if (owner.state().disposed || owner.state().topologyDirty) {
            continue;
          }
          const scope = options.scope && owner.selectScope(options.scope);
          if (needsSelectionMembership(scope, candidateIds)) {
            candidates = undefined;
            await owner.membership.prepare();
          }
          if (!candidates) {
            if (owner.state().registryPrepared) {
              const reconcile = owner.configRefresh();
              if (reconcile) {
                owner.prepare();
              }
              let inspected = 0;
              for (const id of selectionDirtyIds(scope, candidateIds)) {
                if (reconcile && inspected++ === MAX_SESSION_ROW_FACTS_KEYS) {
                  await yieldSessionListWork();
                  const state = owner.state();
                  if (state.disposed || state.topologyDirty || !state.registryPrepared) {
                    break;
                  }
                  inspected = 1;
                  owner.prepare();
                }
                if (reconcile && metadataOnly && reconcileConfigMetadata(id)) {
                  continue;
                }
                const row = owner.rows.get(id);
                if (
                  row?.entryAcquisitionPending &&
                  row.storedEntry &&
                  row.sharingEntry === row.storedEntry &&
                  !row.unresolvedDatabaseFacts
                ) {
                  owner.acquireEntry(row, row.storedEntry);
                }
              }
              if (reconcile) {
                const state = owner.state();
                if (state.disposed || state.topologyDirty || !state.registryPrepared) {
                  continue;
                }
              }
            }
            candidates = selectionDirtyIds(scope, candidateIds);
          }
          if (includeCatalog && owner.catalog.needsInitialRead) {
            await owner.catalog.refresh();
          }
          const selected = new Set<string>();
          for (let next = candidates.next(); !next.done; next = candidates.next()) {
            const id = next.value;
            if (
              attempted.has(id) ||
              !rowNeedsDatabaseRead(owner.rows.get(id), metadataOnly, options.prepareArchivedFacts)
            ) {
              continue;
            }
            const pending = bulkReads.get(id) ?? exactReads.get(id)?.completion.promise;
            if (pending) {
              held.add(pending);
            } else if (selected.add(id).size === MAX_SESSION_ROW_FACTS_KEYS) {
              break;
            }
          }
          if (selected.size) {
            for (const id of selected) {
              attempted.add(id);
            }
            await readSelectionBatch(selected, false);
          } else if (held.size) {
            await Promise.all(held);
            held.clear();
            candidates = undefined;
          } else {
            break;
          }
        }
        if (!owner.state().disposed) {
          owner.prepare();
        }
      } finally {
        release();
      }
    });
    if (!candidateIds) {
      const sharedPreparation = preparation.finally(() => {
        selectionPreparations.delete(preparationKey);
      });
      selectionPreparations.set(preparationKey, sharedPreparation);
      return sharedPreparation;
    }
    return preparation;
  }
  async function refreshBatch() {
    for (
      let pending = exactPreparationsIdle;
      pending && !owner.state().disposed;
      pending = exactPreparationsIdle
    ) {
      await pending.promise;
    }
    for (
      let pending = owner.prepareRegistryFacts();
      pending;
      pending = owner.prepareRegistryFacts()
    ) {
      await pending;
    }
    if (owner.state().disposed) {
      return;
    }
    if (owner.state().topologyDirty) {
      await prepareTopology();
      if (owner.state().disposed || owner.state().topologyDirty) {
        return;
      }
    }
    await owner.membership.prepare();
    if (owner.catalog.needsInitialRead) {
      await owner.catalog.refresh();
    }
    await owner.placementFacts.prepare();
    for (
      let pending = owner.prepareRegistryFacts();
      pending;
      pending = owner.prepareRegistryFacts()
    ) {
      await pending;
    }
    if (
      exactPreparations > 0 ||
      owner.state().topologyDirty ||
      owner.membership.needsPreparation ||
      owner.placementFacts.needsPreparation
    ) {
      return;
    }
    // Cold archived rows only need entry, board, ACP and ownership facts here;
    // accept() discards their transcript facts, so skip the transcript reads.
    const selected = new Set<string>();
    const cold = new Set<string>();
    const held = new Set<Promise<void>>();
    const reconcile = owner.configRefresh();
    if (reconcile) {
      owner.prepare();
    }
    let inspected = 0;
    for (const id of owner.dirty) {
      if (reconcile) {
        if (++inspected > MAX_SESSION_ROW_FACTS_KEYS) {
          break;
        }
        if (reconcileConfigMetadata(id) && !owner.dirty.has(id)) {
          continue;
        }
      }
      const exact = exactReads.get(id);
      const row = owner.rows.get(id);
      if (exact && !row?.pendingDatabaseFacts) {
        held.add(exact.completion.promise);
      } else if (
        (row && isCold(row) ? cold : selected).add(id).size === MAX_SESSION_ROW_FACTS_KEYS
      ) {
        break;
      }
    }
    if (selected.size > 0 || (!reconcile && cold.size === 0)) {
      await readSelectionBatch(selected);
    }
    if (cold.size > 0) {
      await readSelectionBatch(cold, false);
    }
    if (selected.size === 0 && cold.size === 0) {
      await Promise.allSettled(held);
      await yieldSessionListWork();
    }
  }
  return {
    needsMaterialization(this: void) {
      const state = owner.state();
      return (
        !state.disposed &&
        (state.topologyDirty ||
          owner.catalog.needsInitialRead ||
          owner.dirty.size > 0 ||
          owner.membership.needsPreparation ||
          owner.placementFacts.needsPreparation ||
          !owner.metadataReady())
      );
    },
    refresh: materializer.refresh,
    refreshBatch(this: void) {
      return (refreshing ??= refreshBatch().finally(() => {
        refreshing = undefined;
      }));
    },
    prepareExactRows,
    prepareSelection,
    selectionNeedsPreparation,
    retainExactPreparation,
    async withSelectionPreparation<T>(this: void, consume: () => Promise<T>): Promise<T> {
      const release = retainExactPreparation();
      try {
        return await consume();
      } finally {
        release();
      }
    },
    dispose(this: void) {
      exactPreparationsIdle?.resolve();
      for (const [id, read] of queuedExactReads) {
        read.completion.reject(new Error("Session row projection is no longer active"));
        releaseExactRead(id, read);
      }
      queuedExactReads.clear();
    },
  };
}

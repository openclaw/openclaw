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
// Independent archived pages may retain their read scopes concurrently.
const MAX_CONCURRENT_EXACT_ROW_READS = 2;
const MAX_PENDING_EXACT_ROWS = DEFAULT_WORKER_PENDING_TASKS * MAX_SESSION_ROW_FACTS_KEYS;

function exactRowInputBytes(id: string) {
  return 6 * id.length + 3;
}

/** Refreshes borrow projection state; the projection retains revisions, rows, and archive custody. */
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
    selectScope: (
      options: NonNullable<SessionRowSelectionPreparationOptions["scope"]>,
    ) => SelectionScope;
    catalog: { needsInitialRead: boolean; isRefreshing: boolean; refresh: () => Promise<unknown> };
    placementFacts: { prepare: () => Promise<void>; needsPreparation: boolean };
    membership: {
      prepare: () => Promise<void>;
      needsPreparation: boolean;
      needsPreparationIn: (paths: Iterable<string>) => boolean;
      ready: (storePath: string, key: string) => boolean;
    };
    metadataReady: () => boolean;
  },
) {
  const materializer = createSessionRowMaterializer({
    ...owner,
    isActive: () => !owner.state().disposed,
  });
  const exactReads = new Map<string, ExactRowPreparation>();
  const queuedExactReads = new Map<string, ExactRowPreparation>();
  // Each row has one in-flight worker read: bulk batches skip exact-owned rows,
  // and exact preparations join a bulk read already holding their row.
  const bulkReads = new Map<string, Promise<void>>();
  let activeExactReads = 0;
  let exactReadBytes = 0;
  let exactPreparations = 0;
  let exactPreparationsIdle: Deferred | undefined;
  const selectionPreparations = new Map<string, Promise<void>>();
  // Admission and the background drain must share each pending database acquisition.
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
          // Cached selection facts that owe display facts are not this read's answer.
          for (const id of selected) {
            const row = owner.rows.get(id)!;
            if (row.pendingDatabaseFacts && owesTranscriptFacts(row)) {
              row.pendingDatabaseFacts = undefined;
              owner.dirty.add(id);
            }
          }
          await owner.runAsOwner(() => readRows(selected, { materializeCold: true }));
          for (;;) {
            // Wake each key once its accepted slice finishes, not every page after every slice.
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
      // Coalesce the accepted FIFO prefix, keeping failures inside one physical store.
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
  function pendingExactRows(
    queries: readonly records.Lookup[],
    fromSelection: boolean,
    selectedRows?: readonly (records.Row | undefined)[],
    prepared?: ReadonlyMap<string, number>,
  ) {
    const { cfg } = owner.state();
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
        // A display row reads owed transcript facts once per request.
        (!owner.dirty.has(id) &&
          records.ready(row) &&
          (!owesTranscriptFacts(row) || prepared?.has(id))) ||
        selected.has(id) ||
        // A ready row republished after this request's worker read reaches the next request;
        // retained facts still install without another read.
        (records.ready(row) &&
          prepared?.has(id) &&
          prepared.get(id) !== row.databaseFactsRevision &&
          rowNeedsDatabaseRead(id))
      ) {
        continue;
      }
      const bytes = exactRowInputBytes(id);
      // A list reselects under its archive pins after each yield. Leave room for another reader.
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
    return selected;
  }
  /**
   * `prepared` holds one request's read rows by facts revision. Unfinished reads continue;
   * a row republished since its read is served as published.
   */
  function prepareExactRows(
    queries: readonly records.Lookup[],
    fromSelection = false,
    selectedRows?: readonly (records.Row | undefined)[],
    prepared?: Map<string, number>,
  ): Promise<void> | undefined {
    if (owner.state().disposed) {
      return undefined;
    }
    const selected = pendingExactRows(queries, fromSelection, selectedRows, prepared);
    if (selected.size === 0) {
      return undefined;
    }
    const joined = new Set([...selected].flatMap((id) => bulkReads.get(id) ?? []));
    // A joined bulk read skips materialization; its rows get their one exact read after it.
    for (const id of selected) {
      if (!bulkReads.has(id)) {
        prepared?.set(id, owner.rows.get(id)!.databaseFactsRevision);
      }
    }
    const missing = [...selected].filter((id) => !exactReads.has(id) && !bulkReads.has(id));
    const bytes = missing.reduce((total, id) => total + exactRowInputBytes(id), 0);
    if (
      exactReads.size + missing.length > MAX_PENDING_EXACT_ROWS ||
      exactReadBytes + bytes > DEFAULT_WORKER_PENDING_BYTES
    ) {
      throw new WorkerTaskError("Session row preparation capacity reached", "overloaded");
    }
    // Group the admitted agent/store-prefixed identities before
    // appending to the FIFO so interleaved list rows share worker admissions.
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
      exactReadBytes += read.bytes;
    }
    for (const id of selected) {
      if (!isCold(owner.rows.get(id)!)) {
        owner.dirty.add(id);
      }
    }
    queueMicrotask(dispatchExactReads);
    const exact = Promise.all(
      [...selected].flatMap((id) => exactReads.get(id)?.completion.promise ?? []),
    );
    if (joined.size === 0) {
      return exact.then(() => undefined);
    }
    // A list reselects after this wait. Exact callers still need to recheck a bulk read's facts.
    return Promise.all([exact, ...joined]).then(() =>
      fromSelection ? undefined : prepareExactRows(queries, false, undefined, prepared),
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
        // Roster selection reads cached facts only; reads that materialize display rows derive the rest.
        transcript: options.materialize !== false,
      },
      {
        refreshPending: options.materialize === false ? () => false : materializer.refreshPending,
        accept: (ids, facts) => materializer.accept(ids, facts, options),
      },
    );
  }
  function needsSelectionMembership(
    scope: ReturnType<typeof owner.selectScope> | undefined,
    candidateIds?: () => Iterable<string>,
  ) {
    if (scope) {
      return owner.membership.needsPreparationIn(scope.paths.keys());
    }
    if (!owner.membership.needsPreparation) {
      return false;
    }
    if (!candidateIds) {
      return true;
    }
    for (const id of candidateIds()) {
      const row = owner.rows.get(id);
      if (row && !owner.membership.ready(row.storeTarget.storePath, row.key)) {
        return true;
      }
    }
    return false;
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
  function selectionNeedsPreparation(
    options: SessionRowSelectionPreparationOptions = {},
    candidateIds?: () => Iterable<string>,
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
    const scope = options.scope && owner.selectScope(options.scope);
    if (needsSelectionMembership(scope, candidateIds)) {
      return true;
    }
    // Accepted database facts already own selection metadata, even while display is dirty.
    for (const id of selectionDirtyIds(scope, candidateIds)) {
      if (rowNeedsDatabaseRead(id, metadataOnly)) {
        return true;
      }
    }
    return false;
  }
  // Selection and its read loop must agree on this predicate, or preparation never settles.
  function rowNeedsDatabaseRead(id: string, metadataOnly = false) {
    const row = owner.rows.get(id);
    if (metadataOnly) {
      return Boolean(
        row &&
        (!row.storedEntry ||
          row.sharingEntry !== row.storedEntry ||
          row.entryAcquisitionPending ||
          row.unresolvedDatabaseFacts),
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
    candidateIds?: () => Iterable<string>,
  ): Promise<void> | undefined {
    const metadataOnly = options.metadataOnly === true;
    const includeCatalog = !metadataOnly || options.includeCatalog === true;
    if (includeCatalog && !owner.state().disposed && !owner.catalog.needsInitialRead) {
      void owner.runAsOwner(() => owner.catalog.refresh());
    }
    if (options.yieldForCatalog && owner.catalog.isRefreshing) {
      // Adopt completed catalog publications without waiting for a pending renewal.
      return yieldSessionListWork().then(() =>
        prepareSelection({ ...options, yieldForCatalog: false }, candidateIds),
      );
    }
    // Committed metadata can serve a picker while full-row readiness is still pending.
    if (!selectionNeedsPreparation(options, candidateIds)) {
      if (!owner.state().disposed) {
        owner.prepare();
      }
      return undefined;
    }
    const mode = metadataOnly ? (includeCatalog ? "metadata-catalog" : "metadata") : "full";
    const preparationKey = options.scope
      ? JSON.stringify([mode, options.scope.agentId, options.scope.configuredAgentsOnly])
      : mode;
    const selectionPending = !candidateIds && selectionPreparations.get(preparationKey);
    if (selectionPending) {
      return selectionPending;
    }
    const release = retainExactPreparation();
    // Lists share metadata readiness, then only their exact pages build display rows.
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
            await owner.topology();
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
            // Acquire lineage before any batch; keep the dirty cursor across accepted batches.
            // Restart only when another preparation owner or a joined read changes readiness.
            if (owner.state().registryPrepared) {
              for (const id of selectionDirtyIds(scope, candidateIds)) {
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
            }
            candidates = selectionDirtyIds(scope, candidateIds);
          }
          if (includeCatalog && owner.catalog.needsInitialRead) {
            await owner.catalog.refresh();
          }
          const selected = new Set<string>();
          for (let next = candidates.next(); !next.done; next = candidates.next()) {
            const id = next.value;
            if (attempted.has(id) || !rowNeedsDatabaseRead(id, metadataOnly)) {
              continue;
            }
            const pending = bulkReads.get(id) ?? exactReads.get(id)?.completion.promise;
            if (pending) {
              held.add(pending);
            } else if (selected.add(id).size === MAX_SESSION_ROW_FACTS_KEYS) {
              break;
            }
          }
          // Nothing left to read or await: stop rather than spin in microtasks.
          if (selected.size === 0 && held.size === 0) {
            break;
          }
          for (const id of selected) {
            attempted.add(id);
          }
          if (selected.size > 0) {
            const read = createDeferredCore();
            for (const id of selected) {
              bulkReads.set(id, read.promise);
            }
            try {
              await readRows(selected, { materialize: false });
            } finally {
              for (const id of selected) {
                bulkReads.delete(id);
              }
              read.resolve();
            }
          } else {
            await Promise.all(held);
            held.clear();
            candidates = undefined;
          }
        }
        if (!owner.state().disposed) {
          owner.prepare();
        }
      } finally {
        if (!candidateIds) {
          selectionPreparations.delete(preparationKey);
        }
        release();
      }
    });
    if (!candidateIds) {
      selectionPreparations.set(preparationKey, preparation);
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
      await owner.topology();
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
    const selected = new Set<string>();
    const held = new Set<Promise<void>>();
    for (const id of owner.dirty) {
      const exact = exactReads.get(id);
      // Accepted facts finish without a worker read, even while their exact read settles.
      if (exact && !owner.rows.get(id)?.pendingDatabaseFacts) {
        held.add(exact.completion.promise);
      } else if (selected.add(id).size === MAX_SESSION_ROW_FACTS_KEYS) {
        break;
      }
    }
    const read = createDeferredCore();
    for (const id of selected) {
      bulkReads.set(id, read.promise);
    }
    try {
      await readRows(selected);
    } finally {
      for (const id of selected) {
        if (bulkReads.get(id) === read.promise) {
          bulkReads.delete(id);
        }
      }
      read.resolve();
    }
    if (selected.size === 0) {
      // Only exact-owned rows remain dirty; wait for them instead of spinning the drain.
      await Promise.allSettled(held);
      // Let exact callers install their held snapshots before preparing placements again.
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
      // Preserve page priority across search/placement awaits and metadata preparation.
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

import { AsyncLocalStorage } from "node:async_hooks";
import {
  reconcileSessionWorktreeAvailability,
  sessionWorktreeAvailability,
} from "../agents/worktrees/session-lifecycle.js";
import {
  isPreparedSessionSharingChange,
  type readPreparedSessionEntryChange,
} from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { hasSameSessionRowFactsOwner } from "../config/sessions/session-row-facts-owner.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import {
  isSessionStoreTopologyChange,
  sessionChangeScopeAffectsStoredRows,
  type SessionRowChange,
} from "../sessions/session-row-changes.js";
import { isOpenClawAgentDatabaseRegistryChange } from "../state/openclaw-agent-db-registry-listing.js";
import * as profiles from "../state/user-profile-list.js";
import { ensureSessionGroupCatalog } from "./session-group-catalog.js";
import { createSessionMembershipProjection } from "./session-membership-projection.js";
import { createSessionProjectionDrain, yieldSessionListWork } from "./session-projection-work.js";
import { createSessionRowChildProjection } from "./session-row-child-activity.js";
import * as rowMembership from "./session-row-membership-read.js";
import { createSessionRowPlacementProjection } from "./session-row-placement-projection.js";
import type { readPreparedSessionRows } from "./session-row-prepared-read.js";
import * as rowRelations from "./session-row-projection-ancestors.js";
import {
  createSessionRowProjectionArchive,
  isColdArchivedSessionRow as isCold,
} from "./session-row-projection-archive.js";
import { createSessionRowProjectionCatalog } from "./session-row-projection-catalog.js";
import { createSessionRowProjectionContext } from "./session-row-projection-context.js";
import { createSessionRowGenerationMutations } from "./session-row-projection-generation.js";
import * as rowIdentities from "./session-row-projection-identities.js";
import * as rowReads from "./session-row-projection-materialize.js";
import {
  createSessionRowPublication,
  subscribeSessionRowPublications,
} from "./session-row-projection-publication.js";
import * as records from "./session-row-projection-record.js";
import { createSessionRowRefresh } from "./session-row-projection-refresh.js";
import { createSessionRowProjectionRevisions } from "./session-row-projection-revisions.js";
import {
  createSessionRowTopology,
  prepareSessionRowTopologySources,
} from "./session-row-projection-topology.js";
import { createSessionRowProjectionTranscriptUpdates } from "./session-row-projection-transcript.js";
import * as rowScope from "./session-row-scope.js";
import { presentSessionRowTranscriptFields } from "./session-row-transcript-backfill.js";

/** Committed publications own invalidation; each admitted physical store is hydrated once. */
export async function createSessionRowProjection(params: records.ProjectionOptions) {
  // Publications may borrow startup admission; projection work retains its own authority.
  const inOwnerContext = AsyncLocalStorage.snapshot();
  const { env, profileCatalogPath, discoveryRead, subagents } =
    await prepareSessionRowTopologySources();
  let cfg = params.getConfig?.() ?? params.cfg;
  const getPolicyConfig = () => params.getPolicyConfig?.() ?? params.getConfig?.() ?? cfg;
  const rows = new Map<string, records.Row>();
  const childRows = createSessionRowChildProjection({
    context: () => metadata.current,
    matching: (...args) => matching(...args),
    referenced: (ref) => referenced(ref),
    readChildLinks: (row) => readChildLinks(row, true),
  });
  const creators = rowIdentities.createSessionRowCreatorIndex();
  const membership = createSessionMembershipProjection();
  const { invalidateRowMembership, readSessionRowEntry, createStoreRead } =
    rowMembership.createSessionRowEntryReadAccess(membership);
  let stores = new Map<string, records.SessionRowStore>();
  const byStore = new Map<string, Set<string>>(),
    byAgent = new Map<string, Set<string>>();
  const byParent = new Map<string, Set<string>>(),
    byKey = new Map<string, Set<string>>();
  const indexes = { byStore, byAgent, byParent, byKey };
  const referenced = (ref: string) =>
    rowIdentities.firstReferenced(ref, rows, byKey, stores.keys());
  const dirty = new Set<string>();
  const rowFacts = rowMembership.createSessionRowFactsReadiness(rows, () => projection);
  let topologyDirty = true,
    disposed = false;
  const isReady = () => !disposed && !topologyDirty;
  const restoredRuns = rowIdentities.createRestoredCompletionIndex(isReady);
  const registryRead = rowScope.createSessionRowRegistryRead({
    env,
    stores: () => stores,
    isActive: isReady,
    runAsOwner: inOwnerContext,
  });
  const prepareRegistryFacts = () => inOwnerContext(metadata.prepareRuntimeFacts);
  const placementFacts = createSessionRowPlacementProjection(
    params.placementFactsReader,
    () => (!disposed && topologyDirty ? topology() : prepareRegistryFacts()),
    env,
  );
  let epoch = 0;
  const revisions = createSessionRowProjectionRevisions(rows, byKey, (at) =>
    inOwnerContext(subagents.snapshotIdentity)
      ? metadata.current.subagentRuns.atTime(at)
      : undefined,
  );
  let profileSharingRevision: object | undefined;
  // Fence committed and reconciled membership, not its later copy into a display row.
  membership.onMembershipChange(() => {
    revisions.invalidate();
    revisions.invalidateDisclosure();
  });
  let materializedCount = 0;
  let scope: ReturnType<typeof rowScope.prepareSessionRowScopes>;
  const ensureMaterialized = createSessionProjectionDrain({
    beforeEnsure() {
      if (!disposed && !catalog.needsInitialRead) {
        void inOwnerContext(() => catalog.refresh());
      }
    },
    hasWork: () => needsMaterialization(),
    refresh: () => refreshBatch(),
    needsYield: () => dirty.size > 0 || topologyDirty,
    // Adopt published catalog reads without waiting for an in-flight renewal.
    idle: () => (catalog.isRefreshing ? yieldSessionListWork() : Promise.resolve()),
    runAsOwner: inOwnerContext,
  });
  const catalog = createSessionRowProjectionCatalog({
    modelCatalog: params.modelCatalog,
    getModelCatalog: params.getModelCatalog,
    onInvalidated: () => mark({ all: true, scope: "catalog" }),
    onRefreshed(changedAgents) {
      if (!changedAgents || changedAgents.size > 0) {
        epoch++;
        revisions.invalidate();
        revisions.publishFacts();
        metadata.invalidate({ all: true, scope: "catalog" });
        archive.invalidateRows(
          { all: true, scope: "catalog", runtimeOwnershipChanged: true },
          changedAgents
            ? [...changedAgents].flatMap((agentId) => matching({ agentId }))
            : rows.values(),
        );
      }
      void ensureMaterialized().catch(() => {});
    },
  });
  const metadata = createSessionRowProjectionContext(subagents, {
    state: () => ({ cfg, epoch, disposed }),
    prepareRegistry: () => registryRead.prepare(),
    invalidateChildren: childRows.invalidate,
  });
  /** The page's exact facts read owns transcript fields; publish them with the row. */
  function publishTranscriptFacts(
    row: records.MaterializedRow,
    facts: records.RetainedSessionRowDatabaseFacts | undefined,
  ) {
    if (facts?.transcriptPreview === undefined) {
      return;
    }
    const { selectedModel, cfg: source } = row.materialized.source;
    revisions.publishTranscript(
      row,
      {
        ...presentSessionRowTranscriptFields(
          {
            ...row.storeTarget,
            agentId: row.agentId,
            storeAgentId: row.storeTarget.agentId,
            sessionKey: row.key,
            sessionId: row.entry.sessionId,
            sessionEntry: row.entry,
            model: selectedModel && {
              selectedProvider: selectedModel.provider,
              selectedModel: selectedModel.model,
              config: source,
            },
          },
          {
            hasMessages: facts.transcriptHasMessages,
            lastMessagePreview: facts.transcriptPreview,
            lastAssistantMessage:
              facts.transcriptAssistantMessage === "unknown"
                ? (row.lastAssistantMessage ?? null)
                : facts.transcriptAssistantMessage,
            terminalModel: facts.transcriptTerminalModel ?? null,
          },
        ),
        fallbackTitle: facts.fallbackTitle,
      },
      cfg,
      metadata.current,
    );
  }
  const archive = createSessionRowProjectionArchive({
    rows,
    indexes,
    dirty,
    publishFacts: revisions.publishFacts,
    put,
    config: () => cfg,
    context: () => metadata.current,
    referenced,
    release(id) {
      transcriptUpdates.remove(id);
      dirty.delete(id);
    },
    invalidateFacts(row) {
      row.publishedSource = undefined;
      rowFacts.invalidate(row, true);
    },
  });
  function remove(id: string) {
    archive.forget(id);
    transcriptUpdates.remove(id);
    const row = rows.get(id);
    if (row) {
      childRows.remove(row);
      rowFacts.track(row, undefined);
      revisions.invalidate(true);
      // A removed session leaves every authorization check behind.
      revisions.invalidateDisclosure();
      invalidateRowMembership(row);
      archive.markRelated(row);
      creators.update(row);
      rowIdentities.indexSessionRow(row, indexes, true);
      restoredRuns.update(row.storedEntry);
      rows.delete(id);
      revisions.publishFacts(row);
      revisions.publishSelection(row, true);
      // Cold dependents reselect only after the removed parent is absent from the inventory.
      archive.markRelated(row);
      if (row.entry && !byKey.has(`id:${row.entry.sessionId}`)) {
        placementFacts.forget(row.entry.sessionId);
      }
    }
    dirty.delete(id);
  }
  function put(row: records.Row) {
    const previous = rows.get(records.identity(row));
    restoredRuns.update(previous?.storedEntry, row.storedEntry);
    childRows.replace(row);
    creators.update(previous, row);
    if (previous && previous.generation !== row.generation) {
      transcriptUpdates.remove(records.identity(row));
    }
    rows.set(records.identity(row), row);
    rowFacts.track(row, row.unresolvedDatabaseFacts);
    rowIdentities.indexSessionRow(row, indexes, false, previous);
    placementFacts.update(row, previous, (sessionId) =>
      [...(byKey.get(`id:${sessionId}`) ?? [])].flatMap((id) => rows.get(id) ?? []),
    );
    // Index updates are synchronous; publish only after the accepted row is installed.
    revisions.replace(previous, row);
  }
  function acquireEntry(row: records.Row, storedEntry: records.Row["storedEntry"]) {
    if (storedEntry?.archivedAt !== undefined) {
      inOwnerContext(() => metadata.prepare(epoch, cfg, matching, put, referenced));
    }
    return records.acquireSessionRowEntry({
      row,
      rows,
      storedEntry,
      cfg,
      context: metadata.current,
      referenced,
      remove,
      put,
      markRelated: archive.markRelated,
      archive,
    });
  }
  const matching = (query: records.Query, kind = "key") =>
    rowScope.selectMatchingSessionRows({ rows, indexes, scope }, query, kind);
  const assertActive = () => {
    if (disposed) {
      throw new Error("Session row projection is no longer active");
    }
  };
  const lookup = (query: records.Lookup) =>
    disposed
      ? undefined
      : rowReads.lookupSessionRow(query, cfg, rows, byKey, scope, stores, assertActive);
  function enqueue(row: records.Row | undefined) {
    if (row) {
      dirty.add(records.identity(row));
    }
  }
  const markStoredRow = createSessionRowPublication({
    invalidateSelection: () => revisions.invalidate(true),
    store: (path) => stores.get(path),
    runAsOwner: inOwnerContext,
    registryFactsReady: () => Boolean(inOwnerContext(subagents.snapshotIdentity)),
    acquireEntry,
    placement: placementFacts,
    invalidateFacts: (row, domain) => rowFacts.invalidate(row, domain),
    enqueue,
    defer(row) {
      put(row);
      enqueue(row);
    },
    deferArchive: (row) => archive.deferAcquisition(row),
    remove,
  });
  const topology = createSessionRowTopology({
    env,
    profileCatalogPath,
    discovery: discoveryRead,
    run: inOwnerContext,
    state: () => ({ cfg, stores, disposed, dirty: topologyDirty }),
    config: () => params.getConfig?.() ?? cfg,
    rows,
    byStore,
    byAgent,
    createStoreRead,
    remove,
    put,
    acquire(row, entry) {
      enqueue(acquireEntry(row, entry));
    },
    setConfig(next) {
      cfg = next;
    },
    setStores(next) {
      stores = next;
    },
    publish(nextScope, read) {
      scope = nextScope;
      revisions.publishSelection();
      // Topology and config changes during this read are picked up by a subsequent publication.
      topologyDirty = read.rerun;
      for (const change of read.touched.values()) {
        const live = matching({ ...change, key: change.sessionKey });
        if (live.length === 0) {
          // The publication found no store to place it in; place it against the new stores.
          mark(change);
        }
        for (const row of live) {
          if (!isCold(row)) {
            dirty.add(records.identity(row));
          }
        }
      }
    },
    prepareExactRows: (queries) => prepareExactRows(queries),
  });
  function mark(
    original: SessionRowChange,
    prepared?: ReturnType<typeof readPreparedSessionEntryChange>,
  ) {
    if (
      isSessionStoreTopologyChange(original) &&
      isOpenClawAgentDatabaseRegistryChange(original) &&
      registryRead.isCurrent()
    ) {
      return;
    }
    if ("sessionKey" in original && sessionChangeScopeAffectsStoredRows(original)) {
      topology.touch(original);
    }
    const change = rowFacts.conservativeChange(
      original,
      (path) => scope?.physicalPaths(path) ?? [path],
    );
    const broad = "all" in change;
    if (change !== original) {
      // The original broad fence reached compact membership as well as display rows.
      membership.invalidate(change);
    }
    if (broad && (change.scope === "config-presentation" || change.scope === "config-profiles")) {
      cfg = inOwnerContext(() => params.getConfig?.() ?? cfg);
      metadata.adoptPresentationConfig(rows.values(), cfg);
    }
    childRows.mark(change);
    epoch++;
    const identityRevision = metadata.current.identityProjection?.revision;
    const catalogOnly = broad && change.scope === "catalog" && !change.factsInvalidated;
    // Catalog adoption invalidates model facts only when its completed policy changes.
    const presentationOnly =
      !(catalogOnly && params.getModelCatalog) &&
      metadata.invalidate(change) &&
      !change.factsInvalidated;
    revisions.publishRuntimeChange(change);
    if (!presentationOnly || metadata.current.identityProjection?.revision !== identityRevision) {
      // Complete entry publications let the accepted-row owner compare selection facts.
      const entryPublication = !broad && change.scope === "session-entry";
      revisions.invalidate(!catalogOnly && (!entryPublication || Boolean(change.factsInvalidated)));
      // Recall re-authorizes against membership, visibility and selection facts. Transcript
      // publications, writer-certified entry publications (decided by the row owner's access
      // comparison in `replace()`) and turn progress on an existing lifecycle never change who
      // may read a session. Membership has its own listener; entry writes stay certified. Every
      // other publication can move authorization and keeps fencing recall.
      const facts = broad ? undefined : change.facts;
      const turnProgress =
        facts?.kind === "replacement" && !facts.lifecycleChanged && !change.factsInvalidated;
      // Omitting `facts` is a metadata/liveness notification: the producer publishes no stored
      // row fact, and the durable owner publishes its own certified entry change. `unchanged`
      // makes the same statement in bound publications. Neither moves who may read a session;
      // an unreadable `facts` getter still reports `factsInvalidated` and stays conservative.
      const livenessOnly =
        !broad && !change.factsInvalidated && (!("facts" in change) || facts?.kind === "unchanged");
      if (
        !presentationOnly &&
        change.scope !== "transcript" &&
        !turnProgress &&
        !livenessOnly &&
        !(entryPublication && !change.factsInvalidated && isPreparedSessionSharingChange(change))
      ) {
        revisions.invalidateDisclosure();
      }
    }
    placementFacts.invalidateChange(change);
    if (broad) {
      if (isSessionStoreTopologyChange(change) || change.scope === "config") {
        topologyDirty = true;
        topology.rerun();
      }
      if (change.scope === "catalog" || change.scope === "config") {
        catalog.invalidate();
      }
      // Renewal serves the old catalog until its replacement is adopted.
      if (!presentationOnly && (!catalogOnly || !params.getModelCatalog)) {
        archive.invalidateRows(
          change,
          typeof change.scope === "string" ? rows.values() : matching(change.scope),
        );
      }
    } else if (!change.factsInvalidated && (change.scope === "automation" || presentationOnly)) {
      const affected = matching({ key: change.sessionKey }).filter((row) => !isCold(row));
      for (const row of affected) {
        if (change.agentId && row.agentId !== change.agentId) {
          continue;
        }
        const id = records.identity(row);
        // Runtime summary state does not change the entry-derived materialization.
        if (presentationOnly && row.facts) {
          row.facts.refreshActivitySummary(cfg);
        } else {
          dirty.add(id);
        }
      }
    } else if (!presentationOnly) {
      rowScope.visitSessionRowPublicationTargets(change, {
        matching,
        scope,
        stores,
        publish: (row) => {
          revisions.withChangeScope(change.scope, () => markStoredRow(row, change, prepared));
        },
      });
    }
    // Dirty keys retain failed background work for the next reader.
    void ensureMaterialized().catch(() => {});
  }
  const { readSourceEntry, readChildLinks, linkedRows, readPreparedSpawnedBy } =
    rowRelations.createSessionRowRelationReads({
      env,
      inOwnerContext,
      isReady,
      assertCurrent: assertActive,
      preparedContext: () => metadata.readPrepared(epoch),
      lookup,
      config: () => cfg,
      rows,
      byParent,
      dirty,
      referenced,
      readEntry: readSessionRowEntry,
      acquireEntry,
    });
  function materialize(
    row: records.Row,
    readRow = rowReads.readResidentSessionRow,
    preparedDatabaseFacts?: records.PreparedSessionRowDatabaseFacts,
    repositoryWorkspace?: records.Inputs["preparedRepositoryWorkspace"],
  ) {
    const retained = row.retainedDatabaseFacts;
    const databaseFacts =
      preparedDatabaseFacts ??
      (records.isPreparedSessionRowDatabaseFacts(retained) ? retained : undefined);
    if (!records.hasEntry(row) || (!databaseFacts && !isIncognitoSessionKey(row.key))) {
      return false;
    }
    catalog.notePresented();
    const links = readChildLinks(row, databaseFacts !== undefined);
    const prepared = readRow({
      row,
      membership: isIncognitoSessionKey(row.key)
        ? undefined
        : (membership.membership(row.storeTarget.storePath, row.key) ?? []),
      cfg,
      modelCatalog: catalog.current,
      configuredAgentIds: metadata.configuredAgentIds,
      revisions: metadata.materializedRevisions,
      context: metadata.current,
      subagentInputs: metadata.subagentInputs,
      gatewayContext: params.context,
      physicalPaths: scope.physicalPaths,
      placementFactsReader: placementFacts,
      links,
      readSourceEntry: (key) => readSourceEntry(row, key, databaseFacts !== undefined),
      databaseFacts,
      repositoryWorkspace,
    });
    if (!isIncognitoSessionKey(row.key)) {
      placementFacts.register(row.entry.sessionId);
    }
    revisions.materialized(row, {
      ...prepared,
      materializedSequence: ++materializedCount,
      ...metadata.materializedRevisions,
    });
    if (!isIncognitoSessionKey(row.key) && records.ready(row)) {
      publishTranscriptFacts(row, databaseFacts);
    }
    return true;
  }
  const {
    refresh,
    refreshBatch,
    prepareExactRows,
    prepareSelection,
    selectionNeedsPreparation,
    needsMaterialization,
    withSelectionPreparation,
    retainExactPreparation,
    dispose: disposeRefresh,
  } = createSessionRowRefresh({
    rows,
    dirty,
    env,
    state: () => ({
      cfg,
      stores,
      disposed,
      topologyDirty: topologyDirty || !profiles.isUserProfileCatalogReady(profileCatalogPath),
      registryPrepared: !disposed && Boolean(inOwnerContext(subagents.snapshotIdentity)),
    }),
    runAsOwner: inOwnerContext,
    lookup,
    prepareRegistryFacts,
    topology,
    selectScope: (options) => scope.select(options),
    catalog,
    placementFacts,
    membership,
    metadataReady: () => Boolean(inOwnerContext(() => metadata.readPrepared(epoch))),
    prepare: () => {
      metadata.prepare(epoch, cfg, matching, put, referenced);
      return cfg;
    },
    acquireEntry,
    materialize,
    retainArchived: (row) => archive.describe(row),
  });
  const transcriptUpdates = createSessionRowProjectionTranscriptUpdates({
    matching,
    mark,
    read: (id) => rows.get(id),
    store: (path) => stores.get(path),
    refresh(id, retained) {
      const row = rows.get(id);
      if (!row || (isCold(row) && !row.pendingDatabaseFacts)) {
        return;
      }
      epoch++;
      // Transcript-only refreshes publish presentation facts without fencing the sharing
      // revision: disclosure, lifecycle, and owner changes invalidate through
      // materialized/replace/remove/mark, and destructive transcript rewrites fence
      // through the transcript owner's fence callback.
      records.invalidateDatabaseFacts(row, retained);
      // Certified transcript facts refresh summaries and previews without replacing the row.
      if (retained && records.ready(row) && !dirty.has(id) && row.facts) {
        row.facts.refreshActivitySummary(cfg, retained);
        publishTranscriptFacts(row, retained);
        revisions.publishFacts(row);
        return;
      }
      dirty.add(id);
      revisions.publishFacts(row);
      void ensureMaterialized().catch(() => {});
    },
    // A transcript fence retires rows the worker already returned, so it must move disclosure too.
    fence: () => {
      revisions.invalidate();
      revisions.invalidateDisclosure();
    },
  });
  const generationMutations = createSessionRowGenerationMutations({
    stores: () => stores,
    matching,
    markRelated: archive.markRelated,
    put,
    remove,
    dirty,
    mark,
    ensureMaterialized,
  });
  const stop = subscribeSessionRowPublications({
    rows,
    byKey,
    dirty,
    revisions,
    advanceRevision: () => epoch++,
    ensureMaterialized,
    publishTranscript: (change) => transcriptUpdates.publish(change),
    invalidateMembership: membership.invalidate,
    mark,
    mutateGeneration: generationMutations.mutate,
  });
  function isCurrent(row: records.Row) {
    return row.privateSource
      ? records.isPrivateSourceCurrent(row.privateSource)
      : records.isCurrentGeneration(row, rows.get(records.identity(row)));
  }
  function prepareRead() {
    if (topologyDirty || !profiles.isUserProfileCatalogReady(profileCatalogPath)) {
      return false;
    }
    metadata.prepare(epoch, cfg, matching, put, referenced);
    return true;
  }
  const describe = rowReads.createSessionRowDescriptionReader({
    runInOwner: inOwnerContext,
    prepare: () => !disposed && prepareRead(),
    lookup,
    dirty,
    refresh,
    describeArchived: (row) => archive.describe(row),
    isCurrent,
    materializePrivate: (row, repository) => materialize(row, undefined, undefined, repository),
    preparePresentation: (row) => metadata.preparePresentation(row, readChildLinks),
  });
  function dispose() {
    disposed = true;
    revisions.dispose();
    registryRead.dispose();
    disposeRefresh();
    metadata.dispose();
    childRows.clear();
    catalog.dispose();
    membership.dispose();
    placementFacts.dispose();
    transcriptUpdates.dispose();
    for (const unsubscribe of stop) {
      unsubscribe();
    }
    [rows, stores, byStore, byAgent, byParent, byKey, dirty].forEach((map) => map.clear());
    rowFacts.clear();
    creators.dispose();
    archive.clear();
  }
  const entrySelection = rowScope.createSessionRowEntrySelector({
    isActive: () => !disposed,
    runAsOwner: inOwnerContext,
    prepare: prepareRead,
    state: () => ({
      cfg,
      scope,
      byAgent,
      byKey,
      byParent,
      rows,
      dirty,
      matching,
      hasUnresolvedCategories: rowFacts.needsPreparation(),
      acquire: (row) =>
        acquireEntry(row, row.retainedDatabaseFacts?.entry ?? readSessionRowEntry(row)),
      referenced,
    }),
  });
  await inOwnerContext(async () => {
    stop.push((await profiles.prepareUserProfileCatalog({ env })).release);
    await ensureSessionGroupCatalog();
    for (;;) {
      await refreshBatch();
      if (disposed || !topologyDirty) {
        return;
      }
    }
  }).catch((error: unknown) => {
    dispose();
    throw error;
  });
  void ensureMaterialized().catch(() => {});
  const { needsExactMembershipPreparation, prepareMembershipFacts, ...membershipRead } =
    rowMembership.createSessionRowMembershipReadAccess({
      membership,
      runInOwner: inOwnerContext,
      isActive: () => !disposed,
      topologyDirty: () => topologyDirty,
      topology,
      lookup,
      stores: () => stores,
      owner: (): Parameters<typeof readPreparedSessionRows>[0] => projection,
      needsRowFactsPreparation: rowFacts.needsPreparation,
      prepareRowFacts: rowFacts.prepare,
    });
  const candidatesForKeys = (keys?: ReadonlyMap<string, ReadonlySet<string>>) =>
    keys &&
    function* () {
      for (const [agentId, agentKeys] of keys) {
        for (const key of agentKeys) {
          yield* byKey.get(records.logicalSessionRowIdentity(agentId, key)) ?? [];
        }
      }
    };
  const projection = {
    readRestoredCompletion: restoredRuns.restore(rows.values()),
    readLinkedWorkParents: (row: records.EntryRow) =>
      Array.from(row.parents, referenced).filter(records.hasEntry),
    ...childRows.readers,
    ...rowReads.createSessionRowLookup({
      assertCurrent: assertActive,
      state: () => ({
        cfg,
        scope,
        stores,
        disposed,
        topologyDirty,
        registryPrepared: !disposed && Boolean(inOwnerContext(subagents.snapshotIdentity)),
      }),
      lookup,
      matching,
      acquireEntry,
      env,
      runInOwner: inOwnerContext,
    }),
    onSelectionChange: revisions.onSelectionChange,
    onFactsChange: revisions.onFactsChange,
    readTaskPublicationRevision: revisions.taskPublication,
    hasLogicalChildEntries: (parent: Pick<records.Row, "agentId" | "key">) =>
      byParent.has(records.logicalSessionRowIdentity(parent.agentId, parent.key)),
    get physicalPaths() {
      return scope.physicalPaths;
    },
    readPreparedRowContext: () =>
      disposed ? undefined : inOwnerContext(() => metadata.readPrepared(epoch)),
    readPreparedSpawnedBy,
    describe,
    async recoverMissingWorktree(selected: records.MaterializedRow, assertRequest: () => void) {
      const { entry } = selected;
      const binding = entry.worktree;
      if (!binding || selected.privateSource) {
        return;
      }
      const id = records.identity(selected);
      const currentRow = () => {
        assertRequest();
        const current = rows.get(id);
        const live = current?.storedEntry;
        if (
          !current ||
          !live ||
          !records.isCurrentGeneration(selected, current) ||
          !hasSameSessionRowFactsOwner(entry, live) ||
          live.worktree?.branch !== binding.branch ||
          live.worktree.repoRoot !== binding.repoRoot
        ) {
          throw new Error("Session changed while recovering its workspace");
        }
        return current;
      };
      if (currentRow().retainedDatabaseFacts?.worktree !== null) {
        return;
      }
      const observation = await reconcileSessionWorktreeAvailability(undefined, env, currentRow, {
        sessionKey: selected.key,
        binding,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      });
      const current = currentRow();
      // Re-adopted checkouts publish through the registry. Retain observations with no record.
      if (
        !observation.record &&
        current.retainedDatabaseFacts?.worktree === null &&
        sessionWorktreeAvailability(observation, current.key)
      ) {
        current.missingWorktree = observation;
        enqueue(current);
        revisions.publishFacts(current);
      }
    },
    ...rowRelations.createSessionRowAncestorReads({
      state: () => ({ cfg, context: metadata.current }),
      referenced,
      lookup,
      pendingLinkedRows(queries) {
        if (dirty.size === 0 && !membership.needsPreparation) {
          return [];
        }
        const pendingChildren = new Map<records.Row, records.Row[]>();
        for (const id of dirty) {
          const row = rows.get(id);
          const next = row?.sharingEntry;
          if (
            !row ||
            !next ||
            (next.parentSessionKey === row.storedEntry?.parentSessionKey &&
              next.spawnedBy === row.storedEntry?.spawnedBy)
          ) {
            continue;
          }
          for (const ref of records.readSessionRowParents(
            row,
            next,
            cfg,
            metadata.current,
            referenced,
          )) {
            const parent = referenced(ref);
            if (parent) {
              const children = pendingChildren.get(parent);
              if (children) {
                children.push(row);
              } else {
                pendingChildren.set(parent, [row]);
              }
            }
          }
        }
        const pending: records.Lookup[] = [];
        for (const row of linkedRows(queries, pendingChildren)) {
          const {
            agentId,
            key,
            storeTarget: { storePath },
          } = row;
          if (
            row.unresolvedDatabaseFacts ||
            row.entryAcquisitionPending ||
            row.sharingEntry !== row.storedEntry ||
            !membership.ready(storePath, key)
          ) {
            pending.push({ agentId, key, storePath });
          }
        }
        return pending;
      },
      prepareExactRows,
      prepareSelection,
      retainExactPreparation,
      retainArchiveRows: archive.retainRows,
      describe,
      inOwnerContext,
      placementFacts,
      membership: {
        prepare: prepareMembershipFacts,
        needsPreparation: needsExactMembershipPreparation,
        get published() {
          return membership.published;
        },
      },
      isActive: () => !disposed,
      projection: (): Parameters<typeof readPreparedSessionRows>[0] => projection,
    }),
    setArchivePageSize: archive.setPageSize,
    ...rowReads.createSessionRowModelFactsReader({
      rows: () => rows.values(),
      onFactsChange: revisions.onFactsChange,
      lookup,
      dirty,
      readSourceEntry,
      state: () => ({ cfg, modelCatalog: catalog.current, rowContext: metadata.current }),
    }),
    ensureMaterialized,
    prepareSelection: (
      options?: Parameters<typeof prepareSelection>[0],
      keys?: ReadonlyMap<string, ReadonlySet<string>>,
    ) => prepareSelection(options, candidatesForKeys(keys)),
    withSelectionPreparation,
    needsSelectionPreparation: (
      options?: Parameters<typeof selectionNeedsPreparation>[0],
      keys?: ReadonlyMap<string, ReadonlySet<string>>,
    ) => selectionNeedsPreparation(options, candidatesForKeys(keys)),
    ...membershipRead,
    get materializedCount() {
      return materializedCount;
    },
    get dirtyRowCount() {
      return dirty.size;
    },
    get needsMaterialization() {
      return needsMaterialization();
    },
    get membershipPublished() {
      return membership.published;
    },
    getPolicyConfig,
    exactSharingTarget(config: typeof cfg, query: Omit<records.Lookup, "storePath">) {
      if (!isReady() || config !== cfg) {
        return undefined;
      }
      const storePath = scope.singleAgentStore(query.agentId);
      const state = storePath && membershipRead.sharingTargetState({ ...query, storePath });
      return state && state.status === "ready" && state.target.canonicalKey === query.key
        ? state.target
        : undefined;
    },
    get sharingRevision() {
      return disposed || topologyDirty ? undefined : revisions.sharing();
    },
    /** Narrower than `sharingRevision`: moves only when who-may-read a session can change. */
    get disclosureRevision() {
      if (disposed || topologyDirty) {
        return undefined;
      }
      // Display refreshes include renames; only the catalog's sharing facts fence Recall.
      const current = profiles.readUserProfileSharingRevision(profileCatalogPath);
      if (current !== profileSharingRevision) {
        profileSharingRevision = current;
        revisions.invalidateDisclosure();
      }
      return revisions.disclosure();
    },
    get state() {
      if (!disposed && !prepareRead()) {
        throw new Error("Session row topology changed; prepare current facts before reading");
      }
      return {
        // Selection owns metadata; sharing separately fences every row publication.
        revision: revisions.selection(),
        cfg,
        policyConfig: getPolicyConfig(),
        modelCatalog: catalog.current,
        rowContext: metadata.current,
        scope: scope.select,
        physicalStorePaths: scope.physicalPaths,
      };
    },
    isCurrent,
    ...entrySelection,
    listCreatedActors: (): ReturnType<typeof creators.list> =>
      creators.list(() => projection.state.scope({}).paths, matching),
    snapshot: (query: records.Lookup, options: records.SnapshotOptions = {}) =>
      records.snapshot(describe(query), metadata.current, options),
    dispose,
  };
  return projection;
}

export type SessionRowProjection = Awaited<ReturnType<typeof createSessionRowProjection>>;

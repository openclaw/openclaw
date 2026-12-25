import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import {
  reconcileSessionWorktreeAvailability,
  sessionWorktreeAvailability,
} from "../agents/worktrees/session-lifecycle.js";
import { collectCanonicalSessionLookupKeys } from "../config/sessions/main-session-key.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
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
import type { SessionDeviceFilter } from "./session-row-placement-projection.types.js";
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
import { observeSessionRowProjectionRetention } from "./session-row-projection-retention.js";
import { createSessionRowProjectionRevisions } from "./session-row-projection-revisions.js";
import {
  createSessionRowTopology,
  prepareSessionRowTopologySources,
} from "./session-row-projection-topology.js";
import { createSessionRowProjectionTranscriptUpdates } from "./session-row-projection-transcript.js";
import * as rowScope from "./session-row-scope.js";
import { presentSessionRowTranscriptFields } from "./session-row-transcript-backfill.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

const projectionWork = channel("openclaw.session.projection");

export async function createSessionRowProjection(params: records.ProjectionOptions) {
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
  const childLinkOrder = rowRelations.createSessionRowChildLinkOrder({
    rows,
    byParent,
    referenced,
  });
  const dirty = new Set<string>();
  const pendingLinks = new Set<string>();
  const pendingMetadata = new Set<string>();
  let linkedRevision = 0;
  const rowFacts = rowMembership.createSessionRowFactsReadiness(rows, () => projection);
  let topologyDirty = true,
    disposed = false;
  let configRefresh = false;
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
  membership.onMembershipChange(() => {
    revisions.invalidate();
    revisions.invalidateDisclosure();
    revisions.invalidateTaskPublication();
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
      invalidateRowFacts(row, true);
    },
  });
  function trackLinkedMetadata(id: string, pending: boolean) {
    if (pending ? !pendingMetadata.has(id) : pendingMetadata.has(id)) {
      if (pending) {
        pendingMetadata.add(id);
      } else {
        pendingMetadata.delete(id);
      }
      linkedRevision++;
    }
  }
  function invalidateRowFacts(row: records.Row, domain: true | "category") {
    const result = rowFacts.invalidate(row, domain);
    const id = records.identity(row);
    if (rows.has(id)) {
      trackLinkedMetadata(id, true);
    }
    return result;
  }
  let relatedIndex:
    | ReturnType<typeof import("./server-methods/session-related-search.js").createRelatedIndex>
    | undefined;
  function remove(id: string) {
    relatedIndex?.remove(id);
    archive.forget(id);
    transcriptUpdates.remove(id);
    pendingLinks.delete(id);
    trackLinkedMetadata(id, false);
    const row = rows.get(id);
    if (row) {
      linkedRevision++;
      childRows.remove(row);
      rowFacts.track(row, undefined);
      revisions.invalidate(true);
      revisions.invalidateDisclosure();
      invalidateRowMembership(row);
      archive.markRelated(row);
      creators.update(row);
      rowIdentities.indexSessionRow(row, indexes, true);
      restoredRuns.update(row.storedEntry);
      rows.delete(id);
      childLinkOrder.update(row, undefined);
      revisions.publishFacts(row);
      revisions.publishSelection(row, true);
      archive.markRelated(row);
      if (row.entry && !byKey.has(`id:${row.entry.sessionId}`)) {
        placementFacts.forget(row.entry.sessionId);
      }
    }
    dirty.delete(id);
  }
  function put(row: records.Row) {
    const rowId = records.identity(row);
    const previous = rows.get(rowId);
    const wasRelinked = pendingLinks.has(rowId);
    row.configDependency =
      previous && previous.storedEntry === row.storedEntry
        ? previous.configDependency
        : records.classifyConfigDependency(row);
    restoredRuns.update(previous?.storedEntry, row.storedEntry);
    childRows.replace(row);
    creators.update(previous, row);
    if (previous && previous.generation !== row.generation) {
      relatedIndex?.remove(rowId);
      transcriptUpdates.remove(rowId);
    }
    rows.set(rowId, row);
    if (previous !== row) {
      childLinkOrder.update(previous, row);
    }
    const sharing = row.sharingEntry;
    if (
      sharing &&
      sharing !== row.storedEntry &&
      (sharing.parentSessionKey !== row.storedEntry?.parentSessionKey ||
        sharing.spawnedBy !== row.storedEntry?.spawnedBy)
    ) {
      pendingLinks.add(rowId);
    } else if (pendingLinks.size) {
      pendingLinks.delete(rowId);
    }
    if (
      previous?.parents !== row.parents ||
      Boolean(previous?.storedEntry) !== Boolean(row.storedEntry) ||
      wasRelinked !== pendingLinks.has(rowId) ||
      (wasRelinked && previous?.sharingEntry !== sharing)
    ) {
      linkedRevision++;
    }
    trackLinkedMetadata(rowId, Boolean(records.hasPendingSessionRowMetadata(row)));
    rowFacts.track(row, row.unresolvedDatabaseFacts);
    rowIdentities.indexSessionRow(row, indexes, false, previous);
    placementFacts.update(row, previous, (sessionId) =>
      [...(byKey.get(`id:${sessionId}`) ?? [])].flatMap((id) => rows.get(id) ?? []),
    );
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
    invalidateFacts: invalidateRowFacts,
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
      linkedRevision++;
      revisions.publishSelection();
      topologyDirty = read.rerun;
      for (const change of read.touched.values()) {
        const live = matching({ ...change, key: change.sessionKey });
        if (live.length === 0) {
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
    if (broad && change.scope === "config") {
      configRefresh = !change.factsInvalidated;
    } else if (broad && change.factsInvalidated) {
      configRefresh = false;
    }
    if (change !== original) {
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
    const presentationOnly =
      !(catalogOnly && params.getModelCatalog) &&
      metadata.invalidate(change) &&
      !change.factsInvalidated;
    revisions.publishRuntimeChange(change);
    if (!presentationOnly || metadata.current.identityProjection?.revision !== identityRevision) {
      const entryPublication = !broad && change.scope === "session-entry";
      revisions.invalidate(!catalogOnly && (!entryPublication || Boolean(change.factsInvalidated)));
      const facts = broad ? undefined : change.facts;
      const turnProgress =
        facts?.kind === "replacement" && !facts.lifecycleChanged && !change.factsInvalidated;
      const livenessOnly =
        !broad && !change.factsInvalidated && (!("facts" in change) || facts?.kind === "unchanged");
      if (
        !presentationOnly &&
        !catalogOnly &&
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
    void ensureMaterialized().catch(() => {});
  }
  const { readSourceEntry, readChildLinks, pendingLinkedRows, readPreparedSpawnedBy } =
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
      storePaths: () => byStore.keys(),
      matchStoredKey: (storePath, key) =>
        [...(byKey.get(`key:${key}`) ?? [])].flatMap((id) => {
          const row = rows.get(id);
          return row?.storeTarget.storePath === storePath ? [row] : [];
        }),
      pendingMetadata,
      referenced,
      readEntry: readSessionRowEntry,
      acquireEntry,
      childLinkOrder,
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
      archive.retainLive(row);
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
    byKey,
    selectScope: (options) => scope.select(options),
    catalog,
    placementFacts,
    membership,
    metadataReady: () => Boolean(inOwnerContext(() => metadata.readPrepared(epoch))),
    configRefresh: () => configRefresh,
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
      records.invalidateDatabaseFacts(row, retained);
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
    relatedIndex?.dispose();
    relatedIndex = undefined;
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
    [rows, stores, byStore, byAgent, byParent, byKey, dirty, pendingLinks].forEach((map) =>
      map.clear(),
    );
    childLinkOrder.clear();
    pendingMetadata.clear();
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
  const { prepareMembershipFacts, ...membershipRead } =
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
  const { createRelatedIndex } = await import("./server-methods/session-related-search.js");
  relatedIndex = createRelatedIndex(
    rows,
    byKey,
    () =>
      !disposed &&
      (params.getConfig?.() ?? cfg).agents?.defaults?.experimental?.localEmbeddings === true,
    params.waitForPostReadyWork,
  );
  const projection = {
    relatedIndex,
    readRestoredCompletion: restoredRuns.restore(rows.values()),
    readSidebarMoveAncestors: (): ReadonlySet<string> => {
      const parents = new Set<records.EntryRow>();
      for (const id of byKey.get("sidebar:moved") ?? []) {
        const child = rows.get(id);
        const key = child?.entry?.$sidebarParentKey;
        if (child && key) {
          const parent = referenced(
            records.parentReference(
              cfg,
              key,
              child.agentId,
              child.storeTarget.storePath,
              referenced,
            ),
          );
          if (records.hasEntry(parent)) {
            parents.add(parent);
          }
        }
      }
      return records.readLinkedAncestorIds(projection.readLinkedWorkParents, [...parents]);
    },
    readSidebarChildren: (key: string) => {
      const ids = byKey.get(`sidebar:${key}`);
      return ids?.size ? Array.from(ids, (id) => rows.get(id)).filter(records.hasEntry) : undefined;
    },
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
    selectedSessionStore(config: typeof cfg, locator: string, agentId: string, key: string) {
      if (!isReady() || cfg !== config) {
        return undefined;
      }
      const selected = scope.selectedStore(locator, agentId);
      const matches = byKey.get(records.logicalSessionRowIdentity(agentId, key));
      if (
        !selected ||
        (matches &&
          (matches.size !== 1 ||
            rows.get(matches.values().next().value!)?.storeTarget.storePath !== selected))
      ) {
        return undefined;
      }
      return stores.get(selected)?.filename;
    },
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
      linkedReadState: () => {
        const relinks = [...pendingLinks].filter((id) => dirty.has(id));
        return {
          revision: linkedRevision,
          membershipRevision: membership.pendingRevision,
          dirty: dirty.size > 0,
          relinks,
          runLinkRevision: relinks.length ? metadata.runLinkRevision : 0,
        };
      },
      pendingLinkedRows: (queries, state) =>
        pendingLinkedRows(queries, metadata.current, state.relinks, state.dirty, membership),
      prepareExactRows,
      prepareSelection,
      retainExactPreparation,
      retainMaterializedRows: archive.retainRows,
      describe,
      inOwnerContext,
      placementFacts,
      membership: {
        prepare: prepareMembershipFacts,
        needsPreparation: (queries) =>
          topologyDirty ||
          membership.needsPreparationFor(queries, (query) =>
            isIncognitoSessionKey(query.key) ? undefined : lookup(query),
          ),
        get published() {
          return membership.published;
        },
      },
      isActive: () => !disposed,
      projection: (): Parameters<typeof readPreparedSessionRows>[0] => projection,
    }),
    setArchivePageSize: archive.setPageSize,
    ...rowReads.createSessionRowModelFactsReader({
      rows,
      rowsForKey: (key) => matching({ key }),
      onFactsChange: revisions.onFactsChange,
      dirty,
      readSourceEntry,
      state: () => ({ cfg, modelCatalog: catalog.current, rowContext: metadata.current }),
    }),
    ensureMaterialized,
    prepareSelection,
    withSelectionPreparation<T>(
      consume: (filter?: SessionDeviceFilter) => Promise<T>,
      environmentId?: string,
    ) {
      return environmentId
        ? withSelectionPreparation(() => placementFacts.withDeviceFilter(environmentId, consume))
        : withSelectionPreparation(consume);
    },
    needsSelectionPreparation: selectionNeedsPreparation,
    needsEntryPreparation: () => dirty.size > 0 || rowFacts.needsPreparation(),
    ...membershipRead,
    get materializedCount() {
      return materializedCount;
    },
    get dirtyRowCount() {
      return dirty.size;
    },
    get configRefresh() {
      return configRefresh;
    },
    get needsMaterialization() {
      return needsMaterialization();
    },
    get membershipPublished() {
      return membership.published;
    },
    getPolicyConfig,
    exactSharingTarget(config: typeof cfg, query: Omit<records.Lookup, "storePath">) {
      if (!isReady() || config !== cfg || cfg.session?.store) {
        return undefined;
      }
      const { agentId, key } = query;
      const { canonicalKey } = resolveSessionStoreIdentity({ cfg, agentId, sessionKey: key });
      if (
        canonicalKey !== key ||
        collectCanonicalSessionLookupKeys({
          agentId,
          canonicalKey,
          mainKey: cfg.session?.mainKey,
          requestedKey: key,
        }).length !== 1
      ) {
        return undefined;
      }
      const storePath = scope.singleAgentStore(agentId);
      const state = storePath && membershipRead.sharingTargetState({ ...query, storePath });
      return state && state.status === "ready" && state.target.canonicalKey === query.key
        ? state.target
        : undefined;
    },
    /** A store that was missing at load has no rows here, so absence counts only once it is loaded. */
    isConfirmedAbsent(query: Omit<records.Lookup, "storePath">) {
      if (!isReady() || lookup(query)) {
        return false;
      }
      const { agentId } = query;
      const { paths } = scope.select({ agentId });
      // Another agent can have the same file loaded without this agent's
      // scope being available. That cannot prove the chat was deleted.
      if (paths.size === 0) {
        return false;
      }
      const configured = resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
      return [...scope.physicalPaths(configured, agentId), ...paths.keys()].every((storePath) =>
        stores.has(storePath),
      );
    },
    get sharingRevision() {
      return disposed || topologyDirty ? undefined : revisions.sharing();
    },
    get disclosureRevision() {
      if (disposed || topologyDirty) {
        return undefined;
      }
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
    residentAgentIds: () => byAgent.keys(),
    listCreatedActors: (): ReturnType<typeof creators.list> =>
      creators.list(() => projection.state.scope({}).paths, matching),
    snapshot: (query: records.Lookup, options: records.SnapshotOptions = {}) =>
      records.snapshot(describe(query), metadata.current, options),
    dispose,
  };
  stop.push(observeSessionRowProjectionRetention(rows, projection));
  if (projectionWork.hasSubscribers) {
    const sample = channel("openclaw.session.projection.sample");
    const report = () =>
      projectionWork.publish({
        pending: projection.needsMaterialization || catalog.hasPendingWork,
        dirty: projection.dirtyRowCount,
        invalidations: epoch,
      });
    sample.subscribe(report);
    stop.push(() => sample.unsubscribe(report));
  }
  return projection;
}

export type SessionRowProjection = Awaited<ReturnType<typeof createSessionRowProjection>>;

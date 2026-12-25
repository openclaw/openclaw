import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { withAgentRosterFactsBatch } from "../agents/agent-scope-config.js";
import { resolveSessionParentSessionKey } from "../channels/plugins/session-conversation.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
  runWithoutSessionActorStorage,
} from "../config/sessions/session-actor-storage-binding.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import { getProviderRegistryIndex } from "../plugins/provider-registry-index.js";
import {
  getPluginRegistryForContext,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { getPluginRuntimeLoadContextState } from "../plugins/runtime/load-context-state.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { SessionRepositoryWorkspaceRecord } from "../state/session-repository-workspaces.types.js";
import { projectSessionDeliveryFields } from "../utils/delivery-context.shared.js";
import { readSessionRowFacts } from "./server-methods/session-placement-read-projection.js";
import { readPreparedGatewayModelMetadata } from "./server-model-catalog-view.js";
import { materializeSessionRowIfChanged } from "./session-row-materialization.js";
import {
  prepareSessionRowModelSearch,
  readSessionRowModelFacts,
  type SessionRowSearchModelFacts,
} from "./session-row-model-facts.js";
import { SessionRowCatalogPending, SessionRowFactsPending } from "./session-row-prepared-read.js";
import { isColdArchivedSessionRow } from "./session-row-projection-archive.js";
import { createSessionRowCapabilityReader } from "./session-row-projection-identities.js";
import { readIncognitoSessionRow } from "./session-row-projection-memory.js";
import * as records from "./session-row-projection-record.js";
import { readSessionRowLookup, type prepareSessionRowScopes } from "./session-row-scope.js";
import {
  createSessionRuntimeResolution,
  type SessionRuntimeResolution,
} from "./session-runtime-resolution.js";
import { resolveStoredSessionKeyForAgentStore } from "./session-store-key.js";
import { prepareSessionUtilityRoute } from "./session-utility-route.js";
import type { SessionListRowContext } from "./session-utils-contracts.js";
import { deriveSessionTitle } from "./session-utils-core.js";
import {
  resolveGatewaySessionDisplayName,
  resolveGatewaySessionKind,
} from "./session-utils-display.js";
import type { ProjectedSessionRowChildLinks } from "./session-utils-projection.js";
import { readSessionRowInputs } from "./session-utils-row.js";
import { parseGroupKey } from "./session-utils-store.js";

export function createSessionRowModelFactsReader(params: {
  rows: ReadonlyMap<string, records.Row>;
  dirty: ReadonlySet<string>;
  rowsForKey: (key: string) => readonly records.Row[];
  onFactsChange: (listener: (change: records.FactsChange) => void) => void;
  readSourceEntry: (row: records.Row, key: string, prepared: boolean) => records.Row["storedEntry"];
  state: () => Pick<
    Parameters<typeof readSessionRowModelFacts>[0],
    "cfg" | "modelCatalog" | "rowContext"
  >;
}) {
  let searchVocabulary:
    | {
        dependencies: unknown[];
        subagentRevision: object;
        matches: ReturnType<typeof prepareSessionRowModelSearch>;
      }
    | undefined;
  params.onFactsChange((change) => {
    if (!searchVocabulary) {
      return;
    }
    if (
      change.kind === "reset" ||
      !params.rowsForKey(change.key).every(searchVocabulary.matches.coversRow)
    ) {
      searchVocabulary = undefined;
    }
  });
  type SearchModelFactsBatchCache = {
    cfg: ReturnType<typeof params.state>["cfg"];
    modelCatalog: ReturnType<typeof params.state>["modelCatalog"];
    rowContext: ReturnType<typeof params.state>["rowContext"];
    preparedModelMetadata: ReturnType<typeof readPreparedGatewayModelMetadata>;
    bySignature: Map<string, SessionRowSearchModelFacts>;
  };
  const searchBatches = new WeakMap<SessionRuntimeResolution, SearchModelFactsBatchCache>();
  const read = (
    target: records.SelectionRow,
    metadataPrepared = false,
    runtimeResolution?: SessionRuntimeResolution,
  ) => {
    const id = records.identity(target);
    const row = params.rows.get(id);
    if (!row?.entry || !records.isCurrentGeneration(target, row)) {
      throw new Error("Session changed while preparing search facts; retry the request");
    }
    if (records.ready(row) && !params.dirty.has(id)) {
      return row.materialized.source;
    }
    const { entry, key, agentId, preparedRuntimeOwnership, preparedAcpMeta } = row;
    if (preparedRuntimeOwnership === undefined) {
      throw new Error("Native session ownership must be prepared before reading search facts");
    }
    const state = params.state();
    let batch: SearchModelFactsBatchCache | undefined;
    if (runtimeResolution) {
      batch = searchBatches.get(runtimeResolution);
      if (
        !batch ||
        batch.cfg !== state.cfg ||
        batch.modelCatalog !== state.modelCatalog ||
        batch.rowContext !== state.rowContext
      ) {
        batch = {
          cfg: state.cfg,
          modelCatalog: state.modelCatalog,
          rowContext: state.rowContext,
          preparedModelMetadata: readPreparedGatewayModelMetadata(state.cfg),
          bySignature: new Map(),
        };
        searchBatches.set(runtimeResolution, batch);
      }
    }
    const canDedupe =
      batch !== undefined &&
      !state.cfg.channels?.modelByChannel &&
      row.entry === row.storedEntry &&
      !entry.parentSessionKey &&
      !resolveSessionParentSessionKey(key) &&
      preparedRuntimeOwnership === null &&
      !preparedAcpMeta &&
      !entry.acp;
    const signature = canDedupe
      ? JSON.stringify([
          agentId,
          entry.modelOverrideSource,
          entry.providerOverride,
          entry.modelOverride,
          entry.modelOverrideRouteResolution,
          entry.modelOverrideFallbackOriginProvider,
          entry.modelOverrideFallbackOriginModel,
          entry.agentHarnessId,
          entry.agentRuntimeOverride,
          entry.modelSelectionLocked,
          entry.pluginOwnerId,
          entry.authProfileOverride,
        ])
      : undefined;
    if (signature !== undefined) {
      const cached = batch!.bySignature.get(signature);
      if (cached) {
        return cached;
      }
    }
    let readParentSource = false;
    const facts = readSessionRowModelFacts(
      {
        ...state,
        entry,
        key,
        agentId,
        preparedRuntimeOwnership,
        preparedAcpMeta,
        preparedModelMetadata:
          batch?.preparedModelMetadata ?? readPreparedGatewayModelMetadata(state.cfg),
        runtimeResolution,
        source: {
          entry: row.storedEntry,
          readSourceEntry: (sourceKey) => {
            readParentSource = true;
            return params.readSourceEntry(row, sourceKey, metadataPrepared);
          },
        },
      },
      "search",
    );
    if (signature !== undefined && !readParentSource) {
      batch!.bySignature.set(signature, facts);
    }
    return facts;
  };
  return {
    modelFacts: read,
    modelSearchMayMatch(search: string) {
      const state = params.state();
      const scope = getPluginRuntimeGatewayRequestScope();
      const registry = getPluginRuntimeGenerationRegistry() ?? getPluginRegistryForContext();
      const { revision: subagentRevision, inputs: subagentInputs } = state.rowContext.subagentRuns;
      const dependencies = [
        state.cfg,
        state.modelCatalog,
        readPreparedGatewayModelMetadata(state.cfg),
        registry,
        registry && getProviderRegistryIndex(registry.providers),
        (scope?.pluginRegistry === registry ? scope?.declaredProviderOwners : undefined) ??
          (registry && getPluginRuntimeLoadContextState(registry)?.declaredProviderOwners),
      ];
      if (
        !searchVocabulary ||
        dependencies.some((value, index) => value !== searchVocabulary!.dependencies[index]) ||
        (searchVocabulary.subagentRevision !== subagentRevision &&
          !searchVocabulary.matches.coversRuns(subagentInputs))
      ) {
        searchVocabulary = {
          dependencies,
          subagentRevision,
          matches: prepareSessionRowModelSearch({ ...state, rows: params.rows.values() }),
        };
      }
      searchVocabulary.subagentRevision = subagentRevision;
      return searchVocabulary.matches(search);
    },
  };
}

export function createSessionRowDescriptionReader(owner: {
  runInOwner: <T>(consume: () => T) => T;
  prepare: () => boolean;
  lookup: (query: records.Lookup) => records.Row | undefined;
  dirty: ReadonlySet<string>;
  refresh: (ids: string[]) => void;
  describeArchived: (row: records.Row | undefined) => records.Row | undefined;
  isCurrent: (row: records.Row) => boolean;
  materializePrivate: (
    row: records.Row,
    repositoryWorkspace?: Readonly<SessionRepositoryWorkspaceRecord> | null,
  ) => void;
  preparePresentation: (row: records.MaterializedRow) => void;
}) {
  return (
    query: records.Lookup,
    captured?: records.Row,
    repositoryWorkspace?: Readonly<SessionRepositoryWorkspaceRecord> | null,
  ) => {
    const memory = getSessionActorStorageBinding({});
    const describe = () => {
      if (!owner.prepare()) {
        return undefined;
      }
      if (
        captured?.preparedPrivate &&
        (captured.key !== query.key ||
          captured.agentId !== query.agentId ||
          (query.storePath !== undefined && captured.storeTarget.storePath !== query.storePath))
      ) {
        return undefined;
      }
      let row = captured?.preparedPrivate ? captured : owner.lookup(query);
      if (row && isIncognitoSessionKey(row.key)) {
        owner.materializePrivate(row, repositoryWorkspace);
      } else {
        if (row && (owner.dirty.has(records.identity(row)) || !row.materialized)) {
          owner.refresh([records.identity(row)]);
          row = owner.lookup(query);
        }
        row = owner.describeArchived(row);
      }
      if (captured && !owner.isCurrent(captured)) {
        return undefined;
      }
      if (!records.ready(row)) {
        return undefined;
      }
      owner.preparePresentation(row);
      return row;
    };
    return owner.runInOwner(() =>
      memory ? runWithSessionActorStorage(memory, describe) : describe(),
    );
  };
}

export function createSessionRowMaterializer(owner: {
  isActive: () => boolean;
  rows: ReadonlyMap<string, records.Row>;
  dirty: Set<string>;
  prepare: () => records.Inputs["cfg"];
  acquireEntry: (row: records.Row, entry: records.Row["storedEntry"]) => records.Row | undefined;
  materialize: (
    row: records.Row,
    read: typeof readResidentSessionRow,
    facts?: records.PreparedSessionRowDatabaseFacts,
  ) => boolean;
  retainArchived: (row: records.MaterializedRow) => void;
}) {
  function refresh(ids: readonly string[], accepted = false) {
    if (!owner.isActive()) {
      return;
    }
    const started = performance.now();
    const cfg = owner.prepare();
    withAgentRosterFactsBatch(cfg, () => {
      const activitySummaryEnabledByAgent = new Map<string, boolean>();
      const runtimeResolution = createSessionRuntimeResolution(cfg);
      const readRow: typeof readResidentSessionRow = (params) =>
        readResidentSessionRow(params, activitySummaryEnabledByAgent, runtimeResolution);
      for (const [offset, id] of ids.entries()) {
        if (offset > 0 && performance.now() - started >= 12) {
          break;
        }
        const current = owner.rows.get(id);
        const databaseFacts = accepted
          ? current?.pendingDatabaseFacts
          : current?.retainedDatabaseFacts;
        if (!records.isPreparedSessionRowDatabaseFacts(databaseFacts)) {
          continue;
        }
        if (!accepted && !records.canRetainSessionRowRuntimeOwnership(databaseFacts)) {
          continue;
        }
        if (!accepted && current?.unresolvedDatabaseFacts === "category") {
          continue;
        }
        const row =
          current && (accepted ? current : owner.acquireEntry(current, databaseFacts.entry));
        if (row && isColdArchivedSessionRow(row) && !accepted) {
          owner.dirty.delete(id);
          continue;
        }
        if (row && owner.materialize(row, readRow, databaseFacts)) {
          row.pendingDatabaseFacts = undefined;
          row.retainedDatabaseFacts = databaseFacts;
          owner.dirty.delete(id);
          if (accepted && records.ready(row) && row.entry.archivedAt !== undefined) {
            owner.retainArchived(row);
          }
        }
      }
    });
  }
  return {
    refresh,
    refreshPending(this: void, ids: readonly string[]) {
      const pending = ids.filter((id) => owner.rows.get(id)?.pendingDatabaseFacts);
      if (pending.length === 0) {
        return false;
      }
      refresh(pending, true);
      return true;
    },
    accept(
      ids: readonly string[],
      facts: ReadonlyMap<string, records.PreparedSessionRowDatabaseFacts>,
      options: { materializeCold?: boolean; materialize?: boolean } = {},
    ) {
      if (!owner.isActive()) {
        return;
      }
      const cfg = owner.prepare();
      withAgentRosterFactsBatch(cfg, () => {
        for (const id of ids) {
          const current = owner.rows.get(id);
          let databaseFacts = facts.get(id);
          const row =
            current &&
            owner.acquireEntry(
              databaseFacts &&
                (current.hasBoard !== databaseFacts.hasBoard || current.unresolvedDatabaseFacts)
                ? {
                    ...current,
                    hasBoard: databaseFacts.hasBoard,
                    unresolvedDatabaseFacts: undefined,
                  }
                : current,
              databaseFacts?.entry,
            );
          if (row?.storedEntry && databaseFacts && databaseFacts.entry !== row.storedEntry) {
            databaseFacts = { ...databaseFacts, entry: row.storedEntry };
          }
          if (row && databaseFacts) {
            row.preparedAcpMeta = databaseFacts.acpMeta;
            row.preparedRuntimeOwnership = databaseFacts.runtimeOwnership;
            row.runtimeOwnershipDependencies = databaseFacts.runtimeOwnershipDependencies;
          }
          if (row && !row.materialized && !options.materializeCold) {
            if (!isColdArchivedSessionRow(row)) {
              row.retainedDatabaseFacts = databaseFacts;
            }
            owner.dirty.delete(id);
          } else if (row) {
            row.pendingDatabaseFacts = databaseFacts;
            row.retainedDatabaseFacts = databaseFacts;
          }
        }
      });
      if (options.materialize !== false) {
        refresh(ids, true);
      }
    },
  };
}

export function readResidentSessionRow(
  params: {
    row: records.Row & { entry: NonNullable<records.Row["entry"]> };
    membership?: readonly string[];
    cfg: records.Inputs["cfg"];
    modelCatalog: records.Inputs["modelCatalog"];
    configuredAgentIds: ReadonlySet<string>;
    revisions: { profileRevision: number; subagentRevision: number };
    context: SessionListRowContext;
    subagentInputs: SessionListRowContext["subagentRuns"]["inputs"];
    gatewayContext: Parameters<typeof readSessionRowFacts>[0]["context"];
    physicalPaths: Parameters<typeof readSessionRowFacts>[0]["physicalPaths"];
    placementFactsReader?: Parameters<typeof readSessionRowFacts>[0]["placementFactsReader"];
    links: ProjectedSessionRowChildLinks;
    readSourceEntry: (key: string) => records.Row["storedEntry"];
    databaseFacts?: records.PreparedSessionRowDatabaseFacts;
    repositoryWorkspace?: Readonly<SessionRepositoryWorkspaceRecord> | null;
  },
  activitySummaryEnabledByAgent?: Map<string, boolean>,
  runtimeResolution?: SessionRuntimeResolution,
) {
  const { row, cfg, context } = params;
  row.privateSource?.assertCurrent();
  const prepared = row.preparedPrivate;
  if (!prepared && isIncognitoSessionKey(row.key)) {
    throw new Error("Incognito session descriptions require awaited row preparation");
  }
  const databaseFacts = params.databaseFacts ?? prepared?.databaseFacts;
  if (!databaseFacts) {
    throw new Error("Session rows require prepared database facts");
  }
  let read: ReturnType<typeof readSessionRowInputs>;
  try {
    read = readSessionRowInputs({
      physicalPaths: params.physicalPaths,
      key: row.key,
      agentId: row.agentId,
      entry: row.entry,
      cfg,
      preparedAcpMeta: databaseFacts.acpMeta,
      preparedRuntimeOwnership: databaseFacts.runtimeOwnership,
      runtimeResolution,
      preparedModelMetadata: readPreparedGatewayModelMetadata(cfg),
      preparedRepositoryWorkspace: databaseFacts.repositoryWorkspace,
      preparedWorktree: databaseFacts.worktree ?? row.missingWorktree,
      configuredAgentIds: params.configuredAgentIds,
      store: prepared?.entries ?? {},
      storePath: row.storeTarget.storePath,
      storeAgentId: row.storeTarget.agentId,
      active: prepared ? undefined : false,
      activeModel: prepared ? undefined : (row.fallbackModel ?? null),
      terminalModel: prepared ? (prepared.terminalModel ?? null) : undefined,
      modelCatalog: params.modelCatalog,
      modelSource: {
        entry: row.storedEntry,
        readSourceEntry: prepared ? (key) => prepared.entries[key] : params.readSourceEntry,
      },
      rowContext: context,
      preparedTitle: {
        derivedTitle:
          deriveSessionTitle(
            row.entry,
            prepared?.titleFields?.firstUserMessage,
            resolveGatewaySessionDisplayName(row.key, row.entry),
          ) ??
          row.fallbackTitle ??
          undefined,
        lastMessagePreview: prepared?.titleFields?.lastMessagePreview ?? row.lastMessagePreview,
        lastAssistantMessage: row.lastAssistantMessage,
      },
      skipTranscriptUsageFallback: true,
      hasMessages: databaseFacts.transcriptHasMessages ?? row.hasMessages,
      includeSwarmChildren: true,
      childLinks: prepared ? undefined : params.links,
    });
  } catch (error) {
    if (error instanceof PluginInstanceUnavailableError) {
      throw new SessionRowCatalogPending();
    }
    throw error;
  }
  const { inputs, presentation } = read;
  inputs.subagentRunInputs = params.subagentInputs;
  const members = params.membership;
  const membership =
    members &&
    (row.membership.size !== members.length || members.some((id) => !row.membership.has(id)))
      ? new Set(members)
      : row.membership;
  const materialized = materializeSessionRowIfChanged(row, inputs, membership, params.revisions);
  let activitySummaryEnabled: boolean | undefined;
  if (row.entry.sessionId && !row.entry.initializationPending) {
    const defaults =
      !row.entry.providerOverride && !row.entry.modelOverride && !row.entry.authProfileOverride
        ? activitySummaryEnabledByAgent
        : undefined;
    activitySummaryEnabled = defaults?.get(row.agentId);
    if (activitySummaryEnabled === undefined) {
      activitySummaryEnabled = Boolean(prepareSessionUtilityRoute(cfg, row.agentId, row.entry).ref);
      defaults?.set(row.agentId, activitySummaryEnabled);
    }
  }
  const factsInput = {
    cfg,
    target: row,
    entry: row.entry,
    preparedRuntimeOwnership: databaseFacts.runtimeOwnership,
    context: params.gatewayContext,
    physicalPaths: params.physicalPaths,
    placementFactsReader: params.placementFactsReader,
    activitySummaryEnabled,
    databaseFacts,
  };
  const priorFacts = row.materialized?.source.cfg === cfg ? row.facts : undefined;
  const facts = priorFacts?.matches(factsInput) ? priorFacts : readSessionRowFacts(factsInput);
  row.privateSource?.assertCurrent();
  return {
    materialized,
    preparedAcpMeta: materialized.source.thinkingProjection.acpMeta ?? null,
    fallbackModel: isDeepStrictEqual(row.fallbackModel, presentation.activeModel)
      ? row.fallbackModel
      : presentation.activeModel,
    facts,
    hasBoard: facts.hasBoard,
    membership,
  };
}

export function readSessionRowEntry(row: records.Row) {
  if (isIncognitoSessionKey(row.key)) {
    const source = row.privateSource;
    if (!source) {
      throw new Error("Incognito session rows require their actor source");
    }
    const memory = captureSessionActorStorageOwner(
      { ...row.storeTarget, sessionKey: row.key },
      {
        assertCurrent: () => source.assertCurrent(),
        authorize: () => source.assertCurrent(),
      },
    );
    return memory?.owner?.readSession(row.key, memory.authority)?.entry;
  }
  const facts = row.pendingDatabaseFacts ?? row.retainedDatabaseFacts;
  if (facts) {
    return facts.entry;
  }

  const { key, agentId, storeTarget } = row;
  throw new SessionRowFactsPending([{ key, agentId, storePath: storeTarget.storePath }]);
}

export function createSessionRowLookup(owner: {
  assertCurrent: () => void;
  state: () => {
    cfg: records.Inputs["cfg"];
    scope: ReturnType<typeof prepareSessionRowScopes>;
    stores: ReadonlyMap<string, records.SessionRowStore>;
    disposed: boolean;
    topologyDirty: boolean;
    registryPrepared: boolean;
  };
  lookup: (query: records.Lookup) => records.Row | undefined;
  matching: (query: records.Query, kind?: string) => records.Row[];
  acquireEntry: (
    row: records.Row,
    storedEntry: records.Row["storedEntry"],
  ) => records.Row | undefined;
  env: NodeJS.ProcessEnv;
  runInOwner: <T>(consume: () => T) => T;
}) {
  return {
    readCapabilityEntry: createSessionRowCapabilityReader(owner),
    findUrlCandidates(
      selection: { shortId: string } | { key: string; slug?: string },
      agentId?: string,
    ) {
      owner.assertCurrent();
      const rows =
        "shortId" in selection
          ? owner.matching({ agentId, key: selection.shortId.toLowerCase().slice(0, 8) }, "url-id")
          : [
              ...owner.matching({ agentId, key: selection.key }),
              ...(selection.slug
                ? owner.matching({ agentId, key: selection.slug }, "url-slug")
                : []),
            ];
      return rows.map((row) => ({
        agentId: row.agentId,
        key: row.key,
        storePath: row.storeTarget.storePath,
      }));
    },
    readPreview(query: records.Lookup) {
      return owner.runInOwner(() => {
        const state = owner.state();
        if (state.disposed || state.topologyDirty) {
          return undefined;
        }
        const row = owner.lookup(query);
        if (!row) {
          return null;
        }
        const entry = row.storedEntry;
        if (!entry || row.sharingEntry !== entry || row.unresolvedDatabaseFacts) {
          return undefined;
        }
        const title = resolveGatewaySessionDisplayName(row.key, entry);
        return {
          entry,
          sessionKey: row.key,
          agentId: row.agentId,
          title,
          derivedTitle:
            deriveSessionTitle(entry, undefined, title) ?? row.fallbackTitle ?? undefined,
          kind: resolveGatewaySessionKind(row.key, entry),
          channel:
            projectSessionDeliveryFields(entry.delivery).channel ?? parseGroupKey(row.key)?.channel,
          updatedAt: entry.updatedAt,
          lastMessagePreview: row.lastMessagePreview,
          archived: entry.archivedAt !== undefined,
        };
      });
    },
    async readLookup(selection: Parameters<typeof readSessionRowLookup>[0], agentId?: string) {
      const selected = owner.state();
      const queries = await owner.runInOwner(() =>
        readSessionRowLookup(selection, {
          agentId: selected.scope.select({ agentId }).agentId,
          env: owner.env,
          stores: selected.stores,
          paths: selected.scope.select({ agentId }).paths,
          matching: owner.matching,
        }),
      );
      return {
        queries,
        isCurrent: () => {
          const current = owner.state();
          return (
            !current.disposed &&
            !current.topologyDirty &&
            current.scope === selected.scope &&
            current.cfg === selected.cfg
          );
        },
      };
    },
    captureIncognitoEvent({ agentId, key }: records.Lookup, captured?: records.Row) {
      const { cfg, disposed } = owner.state();
      if (disposed) {
        return undefined;
      }
      const source = captureSessionActorStorageOwner({ agentId, sessionKey: key });
      const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId, env: owner.env });
      if (source && source.path !== storePath) {
        return undefined;
      }
      if (source?.binding.actor.target.sessionKey === key) {
        try {
          source.binding.actor.assertReadable();
        } catch {
          return undefined;
        }
      }
      const row = runWithoutSessionActorStorage(() =>
        readIncognitoSessionRow({
          cfg,
          key,
          agentId,
          storePath,
          assertCurrent: owner.assertCurrent,
        }),
      );
      // A reset can reuse a session ID without retiring the memory actor.
      return captured && !records.isCurrentGeneration(captured, row) ? undefined : row;
    },
    capture(query: records.Lookup) {
      const row = owner.lookup(query);
      if (!row || row.entry || row.storedEntry === undefined || row.unresolvedDatabaseFacts) {
        return row;
      }
      const state = owner.state();
      return !state.topologyDirty && state.registryPrepared
        ? (owner.acquireEntry(row, row.storedEntry) ?? row)
        : row;
    },
    findBySessionId(query: Parameters<typeof findSessionRowById>[0]) {
      const { disposed, scope } = owner.state();
      return findSessionRowById(query, {
        disposed,
        assertCurrent: owner.assertCurrent,
        scope,
        lookup: owner.lookup,
        matching: owner.matching,
      });
    },
  };
}

function findSessionRowById(
  query: { sessionId: string; agentId?: string; storePath?: string; federated?: boolean },
  owner: {
    disposed: boolean;
    assertCurrent: () => void;
    lookup: (query: records.Lookup) => records.Row | undefined;
    matching: (query: records.Query, kind?: string) => records.Row[];
    scope: ReturnType<typeof prepareSessionRowScopes>;
  },
): records.Row[] {
  if (owner.disposed) {
    return [];
  }
  const memory = captureSessionActorStorageOwner(query, {
    assertCurrent: owner.assertCurrent,
    authorize: owner.assertCurrent,
  });
  if (memory && query.agentId && query.storePath) {
    const snapshot = memory.owner
      ?.listSessions(memory.authority)
      .find((current) => current.entry?.sessionId === query.sessionId);
    const key = snapshot?.target.sessionKey;
    if (!key || (query.federated && isInternalSessionEffectsKey(key))) {
      return [];
    }
    const row = owner.lookup({ ...query, agentId: memory.agentId, key });
    return row?.entry?.sessionId === query.sessionId &&
      (!query.federated || row.entry.incognito === true)
      ? [row]
      : [];
  }
  const candidates = owner.matching({ ...query, key: query.sessionId }, "id");
  if (!query.federated) {
    return candidates;
  }
  const selected = [...new Set(candidates.map((row) => row.key))].flatMap((key) => {
    const paths = owner.scope.select(query).paths;
    const row = records.first(
      owner
        .matching({ ...query, key })
        .filter((candidate) => paths.has(candidate.storeTarget.storePath)),
      paths.keys(),
    );
    return row?.entry?.sessionId === query.sessionId ? [row] : [];
  });
  const privateStores = memory
    ? [{ agentId: memory.agentId, storePath: memory.path }]
    : memorySessionActorOwners
        .list()
        .map((memoryOwner) => ({ agentId: memoryOwner.agentId, storePath: memoryOwner.path }));
  for (const store of privateStores) {
    if (
      (!query.agentId || query.agentId === store.agentId) &&
      (!query.storePath || query.storePath === store.storePath)
    ) {
      selected.push(...findSessionRowById({ ...query, ...store }, owner));
    }
  }
  return selected;
}

export function lookupSessionRow(
  query: records.Lookup,
  cfg: records.Inputs["cfg"],
  rows: ReadonlyMap<string, records.Row>,
  byKey: ReadonlyMap<string, ReadonlySet<string>>,
  scope: ReturnType<typeof prepareSessionRowScopes> | undefined,
  stores: ReadonlyMap<string, records.SessionRowStore>,
  assertCurrent: () => void,
) {
  const { agentId } = query;
  const paths = query.storePath
    ? (scope?.physicalPaths(query.storePath, agentId) ?? [query.storePath])
    : undefined;
  let key = query.key;
  do {
    const candidates = byKey.get(records.logicalSessionRowIdentity(agentId, key));
    if (candidates?.size === 1) {
      const row = rows.get(candidates.values().next().value!);
      if (
        row &&
        (paths ? paths.includes(row.storeTarget.storePath) : stores.has(row.storeTarget.storePath))
      ) {
        return row;
      }
    } else if (candidates) {
      for (const storePath of paths ?? stores.keys()) {
        for (const id of candidates) {
          const row = rows.get(id);
          if (row?.storeTarget.storePath === storePath) {
            return row;
          }
        }
      }
    }
    if (key !== query.key) {
      break;
    }
    key = resolveStoredSessionKeyForAgentStore({
      cfg,
      sessionKey: key,
      agentId,
    });
    if (isIncognitoSessionKey(key)) {
      return readIncognitoSessionRow({
        assertCurrent,
        cfg,
        key,
        agentId,
        storePath: query.storePath,
      });
    }
  } while (key !== query.key);
  return undefined;
}

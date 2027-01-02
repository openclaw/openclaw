import { performance } from "node:perf_hooks";
import {
  resolveNonNegativeIntegerOption,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import pMap from "p-map";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import { withAgentRosterFactsBatch } from "../agents/agent-scope-config.js";
import { createSubagentReadRequesterResolver } from "../agents/subagents/registry/subagent-child-owner-match.js";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { recordSessionRowPartitionCache } from "../infra/gateway-work-metrics.js";
import { getMainThreadTaskName, runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { LEGACY_IMPLICIT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import {
  SESSIONS_LIST_OWNER_LIMIT,
  SESSIONS_LIST_TRANSCRIPT_LIMIT,
} from "../shared/session-list-limits.js";
import { isUnfinishedSubagent } from "../shared/session-run-state.js";
import {
  type SessionToolInventoryPage,
  sessionToolInventoryPages,
  sessionToolListPages,
} from "../shared/session-tool-list-page.js";
import type { SessionAgentActivity } from "../shared/session-types.js";
import { resolveAssistantIdentityName } from "./assistant-identity.js";
import { prepareOperatorModelPresentation } from "./operator-model-presentation.js";
import { gatewayClientSessionCreator } from "./server-methods/gateway-client-identity.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import { resolveGatewayModelSelectionPolicy } from "./server-methods/session-model-selection-policy.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { readPreparedGatewayModelMetadata } from "./server-model-catalog-view.js";
import {
  addSessionOwnerFacetIdentity,
  projectSessionPeopleFacet,
  sortSessionOwnerFacet,
} from "./session-identity-projection.js";
import { getSessionListBaseMiss, retainSessionListBaseMiss } from "./session-list-diagnostics.js";
import type { SessionListDiagnostics } from "./session-list-diagnostics.types.js";
import {
  filterSessionEntries,
  addAgentActivity,
  resolveIndexedSessionListProfile,
  sessionListSearchRowIdentity,
  type SessionEntrySelection,
  type SessionListFilterParams,
  type SessionListFilteredEntries,
} from "./session-list-filters.js";
import {
  createPersonalSessionPinRank,
  mergeSessionEntryPages,
  sortAndLimitSessionEntries,
  type SessionEntryPair,
} from "./session-list-order.js";
import { bindSessionListRowRead } from "./session-list-read-result.js";
import {
  mergeSessionListOwnerCounts,
  retainCurrentSessionListPartitions,
  type SessionListPartitionStore,
} from "./session-list-view-cache.js";
import { projectSessionOwnerRunningCounts } from "./session-owner-running-counts.js";
import {
  awaitSessionProjectionPreparation,
  yieldSessionListWork,
} from "./session-projection-work.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import {
  prepareSessionRowPublication,
  shareSidebarSessionRows,
} from "./session-row-presentation.js";
import {
  selectionRow,
  type Lookup,
  type Query as SessionRowQuery,
  type SelectionRow as SelectionTarget,
} from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { createSessionRowSelection, sessionRowSelectionScopes } from "./session-row-selection.js";
import { createSessionRuntimeResolution } from "./session-runtime-resolution.js";
import type { SessionListRowContext } from "./session-utils-contracts.js";
import { matchesSessionArchiveFilter } from "./session-utils-core.js";
import {
  projectGatewaySessionActiveRun,
  projectGatewaySessionRunState,
} from "./session-utils-display.js";
import { getSessionDefaults } from "./session-utils-model.js";
import type { GatewaySessionRow, SessionsListResult } from "./session-utils.types.js";

const activityFacetOptions: ReadonlySet<string> = new Set<keyof SessionsListParams>([
  "source",
  "rowMode",
  "archived",
  "includeGlobal",
  "includeUnknown",
  "includeDerivedTitles",
  "includeLastMessage",
  "includeActivitySummary",
  "includePeople",
  "excludeCron",
  "excludeDock",
  "excludeSideChats",
  "excludeSubagents",
  "excludeSystem",
  "limit",
  "offset",
  "activeMinutes",
  "sortBy",
  "involvingProfileId",
  "ifRowsRevision",
]);
const ACTIVITY_FACET_SLICE_MS = 8;
const ACTIVITY_FACET_MAX_YIELDS = 16;
class SessionListFacetsPending extends Error {}

function hasStableActivityFacets(params: SessionListFilterParams): boolean {
  return (
    params.opts.sortBy === "activity" &&
    !params.personalPins?.size &&
    Object.keys(params.opts).every((key) => activityFacetOptions.has(key))
  );
}

export function selectSessionEntries(
  params: SessionListFilterParams & {
    defaultLimit?: number;
    yieldProfileFacets?: boolean;
    invited?: boolean;
    partitions?: ReturnType<ReturnType<typeof createSessionRowSelection>["read"]>["partitions"];
    retained?: SessionListPartitionStore;
  },
): SessionEntrySelection {
  const facetDeadline = params.yieldProfileFacets
    ? performance.now() + ACTIVITY_FACET_SLICE_MS
    : Infinity;
  const limit = resolveOptionalIntegerOption(params.opts.limit, { min: 1 }) ?? params.defaultLimit;
  const offset = resolveNonNegativeIntegerOption(params.opts.offset, 0);
  const ownerLimit =
    !(params.opts.pinned === true && params.personalPinRank) &&
    params.ownerFirstActorId &&
    offset === 0
      ? Math.min(limit ?? SESSIONS_LIST_OWNER_LIMIT, SESSIONS_LIST_OWNER_LIMIT)
      : 0;
  const inventory = sessionToolInventoryPages.get(params.opts);
  const pageEnd =
    limit === undefined ? undefined : Math.min(offset + limit, Number.MAX_SAFE_INTEGER);
  const profile =
    params.opts.involvingProfileId && params.profileIndex && !params.opts.activeOnly
      ? { reference: params.opts.involvingProfileId, index: params.profileIndex }
      : undefined;
  const incremental =
    params.partitions &&
    params.retained &&
    !params.opts.activityPulseBoundaries &&
    (profile || !params.opts.involvingProfileId);
  const people =
    params.opts.includePeople && (profile || incremental)
      ? new Map<string, NonNullable<SessionsListResult["people"]>[number]>()
      : undefined;
  const facetParams: SessionListFilterParams = profile
    ? {
        ...params,
        opts: { ...params.opts, involvingProfileId: undefined },
        profilePass: { kind: "facets" },
      }
    : people
      ? {
          ...params,
          collectPeopleCandidates: true,
        }
      : params;
  const rank =
    (params.opts.sortBy ?? "updatedAt") === "updatedAt"
      ? (params.personalPinRank ?? params.sharedPinRank)
      : undefined;
  let filteredResult: SessionListFilteredEntries;
  let peopleSessionCount = 0;
  let peopleIncomplete = false;
  const mergePeople = (part: SessionListFilteredEntries) => {
    if (!people || !part.peopleCandidates) {
      return;
    }
    peopleSessionCount += part.peopleSessionCount ?? 0;
    peopleIncomplete ||= part.peopleIncomplete === true;
    for (const [id, person] of part.peopleCandidates) {
      const previous = people.get(id);
      if (previous) {
        previous.identity = person.identity;
        previous.label = person.label;
        previous.avatarUrl = person.avatarUrl;
        previous.sessionCount += person.sessionCount;
      } else {
        people.set(id, { ...person });
      }
    }
  };
  if (incremental) {
    const retained = params.retained!;
    const sharedPageWindows = retained.sharedPageWindows;
    const activityFacets = profile && hasStableActivityFacets(params);
    const partitions = params.partitions!;
    const revisionFor = (partition: (typeof partitions)[number]) =>
      activityFacets
        ? (params.invited && partition.invitedActivityFacetRevision) ||
          partition.activityFacetRevision
        : params.opts.includeAgentActivity
          ? (partition.rosterRevision ??= {})
          : (params.invited && partition.invitedRevision) || partition.revision;
    retainCurrentSessionListPartitions(retained, partitions, revisionFor);
    const activity = params.opts.includeAgentActivity
      ? new Map<string, SessionAgentActivity>()
      : undefined;
    const unread = params.opts.unreadAgentsOnly ? new Set<string>() : undefined;
    const parts: SessionListFilteredEntries[] = [];
    const expandable =
      sharedPageWindows && !profile
        ? new Map<SessionEntryPair[], { index: number; partition: (typeof partitions)[number] }>()
        : undefined;
    const ownerPages: SessionEntryPair[][] = [];
    const owners = new Map<string, SessionListFilteredEntries["ownerFacet"][number]>();
    const countParts: SessionListFilteredEntries[] | undefined = params.opts
      .includeOwnerSessionCounts
      ? []
      : undefined;
    let totalCount = 0;
    let hits = 0;
    let misses = 0;
    let activityExpiresAt = Infinity;
    const archived = params.opts.archived ?? false;
    const readPartition = (partition: (typeof partitions)[number], revision: object) => {
      if (profile && misses > 0 && performance.now() > facetDeadline) {
        recordSessionRowPartitionCache(0, misses, getMainThreadTaskName());
        throw new SessionListFacetsPending("Activity facets are still being prepared");
      }
      misses++;
      const part = filterSessionEntries({
        ...facetParams,
        entries: () => partition.entries.values(),
      });
      if (!profile) {
        part.entries = sortAndLimitSessionEntries(part.entries, pageEnd, params.opts.sortBy, rank);
        part.ownerEntries = sortAndLimitSessionEntries(
          part.ownerEntries,
          sharedPageWindows ? SESSIONS_LIST_OWNER_LIMIT : ownerLimit,
          params.opts.sortBy,
          rank,
        );
      }
      retained.set(revision, part);
      return part;
    };
    for (const partition of partitions) {
      if (!partition.entries.size || (archived !== "all" && partition.archived !== archived)) {
        continue;
      }
      const revision = revisionFor(partition);
      let part = retained.get(revision);
      if (!part || params.now > (part.activityExpiresAt ?? Infinity)) {
        part = readPartition(partition, revision);
      } else {
        hits++;
        if (expandable && part.entries.length < Math.min(pageEnd ?? Infinity, part.totalCount)) {
          expandable.set(part.entries, { index: parts.length, partition });
        }
      }
      parts.push(part);
    }
    const entries = profile
      ? []
      : mergeSessionEntryPages(
          parts.map((part) => part.entries),
          pageEnd,
          params.opts.sortBy,
          rank,
          expandable?.size
            ? (page) => {
                const source = expandable.get(page);
                if (!source) {
                  return page;
                }
                hits--;
                const part = readPartition(source.partition, revisionFor(source.partition));
                parts[source.index] = part;
                return part.entries;
              }
            : undefined,
        );
    for (const part of parts) {
      mergePeople(part);
      if (!profile) {
        if (activity) {
          for (const item of part.agentActivity ?? []) {
            addAgentActivity(activity, item.agentId, item.reply);
          }
        }
        for (const id of part.unreadAgentIds ?? []) {
          unread?.add(id);
        }
        countParts?.push(part);
        ownerPages.push(part.ownerEntries);
        totalCount += part.totalCount;
      }
      activityExpiresAt = Math.min(activityExpiresAt, part.activityExpiresAt ?? Infinity);
      for (const owner of part.ownerFacet) {
        addSessionOwnerFacetIdentity(owners, owner);
      }
    }
    recordSessionRowPartitionCache(hits, misses, getMainThreadTaskName());
    const facet = !profile && people ? projectSessionPeopleFacet(people, undefined) : undefined;
    filteredResult = {
      entries,
      ownerEntries: mergeSessionEntryPages(ownerPages, ownerLimit, params.opts.sortBy, rank),
      totalCount,
      ownerFacet: sortSessionOwnerFacet(owners),
      ...(activity ? { agentActivity: [...activity.values()] } : {}),
      ...(unread ? { unreadAgentIds: [...unread].toSorted() } : {}),
      ...(countParts ? mergeSessionListOwnerCounts(countParts) : {}),
      ...(facet
        ? {
            people: facet.people,
            peopleIncomplete: peopleIncomplete || facet.overflow,
            peopleSessionCount,
          }
        : {}),
      ...(Number.isFinite(activityExpiresAt) ? { activityExpiresAt } : {}),
    };
  } else {
    filteredResult = filterSessionEntries(
      facetParams,
      params.entriesSorted
        ? inventory
          ? { offset: 0, limit: pageEnd, ownerLimit }
          : { offset, limit, ownerLimit }
        : undefined,
    );
    if (profile) {
      mergePeople(filteredResult);
    }
  }
  if (profile) {
    const { reference, index } = profile;
    const id = resolveIndexedSessionListProfile(params, reference, index);
    const listed = filterSessionEntries({
      ...params,
      *entries(archived) {
        if (id) {
          for (const pair of index.entries(id)) {
            if (matchesSessionArchiveFilter(pair[1], archived)) {
              yield pair;
            }
          }
        }
      },
      entriesSorted: false,
      profilePass: { kind: "rows", id },
    });
    const facet = people ? projectSessionPeopleFacet(people, id) : undefined;
    filteredResult = {
      ...listed,
      ownerFacet: filteredResult.ownerFacet,
      activityExpiresAt: filteredResult.activityExpiresAt,
      ...(facet
        ? {
            people: facet.people,
            peopleIncomplete: peopleIncomplete || facet.overflow,
            peopleSessionCount,
          }
        : {}),
    };
  }
  const { ownerEntries, entries: filtered, ...facets } = filteredResult;
  const sorted = !profile && params.entriesSorted;
  const incrementalRows = !profile && incremental;
  const ordered =
    incrementalRows || sorted
      ? filtered
      : sortAndLimitSessionEntries(filtered, pageEnd, params.opts.sortBy, rank);
  const sharedEntries =
    offset && (incrementalRows || !sorted || inventory) ? ordered.slice(offset) : ordered;
  let entries = sharedEntries;
  let ownerCount = 0;
  if (ownerLimit > 0) {
    const owned =
      sorted || incrementalRows
        ? ownerEntries
        : sortAndLimitSessionEntries(ownerEntries, ownerLimit, params.opts.sortBy, rank);
    ownerCount = owned.length;
    const ownedKeys = new Set(owned.map(([key]) => key));
    entries = [...owned, ...sharedEntries.filter(([key]) => !ownedKeys.has(key))];
  }
  const nextOffset = offset + sharedEntries.length;
  const hasMore = nextOffset < facets.totalCount;
  if (inventory && offset && !hasMore) {
    const start = offset - inventory.pending.length;
    const accepted = start === 0 ? [] : inventoryPrefixes.get(inventory.scan);
    inventory.verify = () => {
      if (!accepted || accepted.length !== start) {
        return false;
      }
      const seen = new Set(accepted);
      for (const stamp of inventory.pending) {
        seen.add(stamp);
      }
      return (
        seen.size === facets.totalCount &&
        ordered.length === facets.totalCount &&
        ordered.every((pair) => seen.delete(inventoryStamp(pair)))
      );
    };
  }
  return {
    ...facets,
    entries,
    ownerCount,
    limitApplied: limit,
    offset,
    nextOffset: hasMore ? nextOffset : null,
    hasMore,
  };
}

function withRunningAgents(
  selection: SessionEntrySelection,
  projection: SessionRowProjection,
  { filters, presentation, prepared }: ReturnType<typeof prepareProjectedSessionList>,
) {
  if (!selection.agentActivity || filters.opts.activeOnly || filters.opts.archived === true) {
    return selection;
  }
  const candidates = presentation.workingCandidateSessionIdsOrKeys();
  if (!candidates?.size) {
    return selection;
  }
  const rows = projection.selectEntries(
    { candidateSessionIdsOrKeys: candidates, sortBy: null },
    true,
  );
  const visible = filterSessionEntries({
    ...filters,
    opts: { ...filters.opts, includeAgentActivity: false, unreadAgentsOnly: false },
    *entries() {
      for (const row of rows) {
        const target = prepared.getTarget(row.key);
        if (
          target?.entry === row.entry &&
          row.entry.archivedAt === undefined &&
          presentation.working(target)
        ) {
          yield [row.key, row.entry];
        }
      }
    },
  });
  const activity = new Map(selection.agentActivity.map((item) => [item.agentId, { ...item }]));
  for (const [key] of visible.entries) {
    addAgentActivity(activity, prepared.getTarget(key)!.agentId, undefined, key);
  }
  return { ...selection, agentActivity: [...activity.values()] };
}

function buildSessionsListResult(
  params: Pick<SessionListFilterParams, "cfg" | "opts" | "modelCatalog">,
  list: SessionEntrySelection & { now: number; storePath: string },
  {
    sessions,
    wireRows,
  }: { sessions: GatewaySessionRow[]; wireRows?: ReturnType<typeof shareSidebarSessionRows> },
  policyConfig: OpenClawConfig,
  client?: GatewayClient | null,
): SessionsListResult {
  const { cfg, opts, modelCatalog } = params;
  const defaultsAgentId = normalizeAgentId(
    opts.agentId || (tryResolveLegacyCompatibilityAgentId(cfg) ?? LEGACY_IMPLICIT_AGENT_ID),
  );
  const preparedDefaultsCatalog =
    modelCatalog instanceof Map ? modelCatalog.get(defaultsAgentId) : undefined;
  const defaultsCatalog =
    modelCatalog instanceof Map ? preparedDefaultsCatalog?.entries : modelCatalog;
  const metadataSnapshot = readPreparedGatewayModelMetadata(cfg, preparedDefaultsCatalog);
  const defaults = getSessionDefaults(cfg, defaultsCatalog, {
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    allowPluginNormalization: false,
    providerPolicySource: preparedDefaultsCatalog?.pluginRegistry ?? "active",
    metadataSnapshot,
  });
  const policy =
    client === undefined
      ? undefined
      : prepareOperatorModelPresentation({
          cfg,
          policyConfig,
          client,
          metadataSnapshot,
        })?.forAgent(defaultsAgentId, defaultsCatalog);
  const sharedRows =
    wireRows ??
    (opts.rowMode === "sidebar" || opts.ifRowsRevision !== undefined
      ? shareSidebarSessionRows(sessions, opts.ifRowsRevision)
      : { sessions });
  const result = {
    ts: list.now,
    path: list.storePath,
    count: sessions.length,
    totalCount: list.totalCount,
    limitApplied: list.limitApplied,
    offset: list.offset > 0 ? list.offset : undefined,
    nextOffset: list.nextOffset,
    hasMore: list.hasMore,
    owners: list.ownerFacet,
    ...(list.agentActivity ? { agentActivity: list.agentActivity } : {}),
    ...(list.unreadAgentIds ? { unreadAgentIds: list.unreadAgentIds } : {}),
    ...(list.ownerSessionCounts ? { ownerSessionCounts: list.ownerSessionCounts } : {}),
    involvingProfileId: list.involvingProfileId,
    ...(list.activityExpiresAt !== undefined ? { activityExpiresAt: list.activityExpiresAt } : {}),
    ...(list.activityPulse ? { activityPulse: list.activityPulse } : {}),
    ...(list.people
      ? {
          people: list.people,
          peopleIncomplete: list.peopleIncomplete,
          peopleSessionCount: list.peopleSessionCount,
        }
      : {}),
    defaults: policy ? policy.defaults(defaults) : defaults,
    ...sharedRows,
  };
  retainSessionListBaseMiss(result, getSessionListBaseMiss(sharedRows));
  return result;
}

const sentinel = (key: string) => key === "global" || key === "unknown";

// Retained selections outlive the request that creates them. A getter made inside
// prepareSessionRowSelection would share that call's closure context, and with it the request's
// prepared options, page and rows.
function readResidentRowContext(projection: SessionRowProjection) {
  return () => projection.state.rowContext;
}

export function prepareSessionRowSelection(
  projection: SessionRowProjection,
  opts: SessionsListParams,
  prepared?: Pick<SessionRowQuery, "key" | "sessionIdOrKey" | "usageOwnerCandidates"> & {
    now?: number;
    rowContext?: SessionListRowContext;
    metadataPrepared?: boolean;
    ordered?: boolean;
    candidateSessionIdsOrKeys?: ReadonlySet<string>;
    candidateKeys?: ReadonlySet<string>;
    ignoreSharedPins?: boolean;
    modelSearchMayMatch?: (search: string) => boolean;
  },
) {
  const { cfg, modelCatalog, scope, rowContext: residentContext } = projection.state;
  const selectedScope = scope(opts);
  const now = prepared?.now ?? Date.now();
  const rowContext = prepared?.rowContext ?? {
    ...residentContext,
    subagentRuns: residentContext.subagentRuns.atTime(now),
  };
  const label = !opts.involvingProfileId ? normalizeOptionalString(opts.label) : undefined;
  const keyed =
    prepared?.key !== undefined ||
    prepared?.sessionIdOrKey !== undefined ||
    prepared?.candidateKeys !== undefined ||
    prepared?.usageOwnerCandidates !== undefined ||
    label !== undefined;
  const parentSessionKey = !keyed && !opts.involvingProfileId ? opts.spawnedBy : undefined;
  const sidebarChildKeys =
    opts.sidebarChildren && opts.spawnedBy
      ? new Set(projection.readSidebarChildren(opts.spawnedBy)?.map((child) => child.key))
      : undefined;
  const broad = !keyed && !parentSessionKey;
  const activeOnly = opts.activeOnly === true;
  const { scopes, roster } = sessionRowSelectionScopes(projection);
  const candidates =
    prepared?.candidateSessionIdsOrKeys &&
    projection.selectEntries(
      {
        agentId: selectedScope.agentId,
        candidateSessionIdsOrKeys: prepared.candidateSessionIdsOrKeys,
        sortBy: null,
      },
      prepared.metadataPrepared === true,
    );
  // Active lists select only the running candidates' keys, which candidate selection
  // expands to every physical row so the store winner is unchanged. Retaining an all-row
  // copy for them cost a full-scope build and per-change upkeep for a few rows. Like keyed
  // lists, they reject duplicate keys only among those rows; broad lists still reject
  // an idle duplicate.
  const activeRows = broad && activeOnly ? candidates : undefined;
  const retained = broad && !activeOnly && selectedScope.paths.size > 0;
  let selection = retained ? scopes.get(selectedScope) : undefined;
  const rows =
    activeRows ??
    (!selection || !prepared?.ordered
      ? (prepared?.candidateKeys
          ? Array.from(prepared.candidateKeys, (key) => ({ key }))
          : [
              {
                key: prepared?.key,
                sessionIdOrKey: prepared?.sessionIdOrKey,
                usageOwnerCandidates: prepared?.usageOwnerCandidates,
                parentSessionKey,
                sidebarChildKeys,
                label: prepared?.key || prepared?.sessionIdOrKey ? undefined : label,
              },
            ]
        ).flatMap((query) =>
          projection.selectEntries(
            { agentId: selectedScope.agentId, ...query, sortBy: null },
            prepared?.metadataPrepared === true,
          ),
        )
      : undefined);
  if (!selection) {
    selection = createSessionRowSelection(
      cfg,
      selectedScope,
      activeOnly,
      readResidentRowContext(projection),
    );
    for (const row of rows!) {
      selection.add(selectionRow(row)!);
    }
    if (retained) {
      scopes.set(selectedScope, selection);
    }
  }
  if (retained && opts.includeAgentActivity) {
    roster.add(selection);
  }
  const selected = selection.read(
    prepared?.ordered ? (opts.sortBy ?? "updatedAt") : undefined,
    candidates,
    prepared?.ordered ? undefined : rows,
    {
      ignoreSharedPins: prepared?.ignoreSharedPins,
      excludeSubagents:
        retained &&
        Boolean(opts.search) &&
        opts.excludeSubagents === true &&
        !opts.involvingProfileId,
    },
  );
  const { entries } = selected;
  let runtimeResolution: ReturnType<typeof createSessionRuntimeResolution> | undefined;
  return {
    cfg,
    opts,
    now,
    modelCatalog,
    entries,
    createdEntries: selection.createdEntries,
    readPartitions: retained && !candidates ? () => selected.partitions : undefined,
    configuredAgentIds: selected.configuredAgentIds,
    involvementKeys: selected.involvementKeys,
    profileIndex: retained && prepared?.ordered ? selected.profileIndex : undefined,
    sharedPinRank: selected.sharedPinRank,
    agentScoped: selectedScope.agentId !== undefined,
    storePath: selectedScope.path,
    userProfileIdentityById: rowContext.userProfileIdentityById,
    getRowContext: () => rowContext,
    getTarget: (key: string): (SelectionTarget & { storeKey?: string }) | undefined => {
      const winner = selected.get(key);
      return !winner || key === winner.key ? winner : { ...winner, storeKey: winner.key };
    },
    getModelFacts: (key: string) =>
      projection.modelFacts(
        selected.get(key)!,
        prepared?.metadataPrepared === true,
        (runtimeResolution ??= createSessionRuntimeResolution(cfg)),
      ),
    modelSearchMayMatch:
      prepared?.modelSearchMayMatch ?? ((search: string) => projection.modelSearchMayMatch(search)),
  };
}

export function filterAndSortSessionEntries(params: SessionListFilterParams): SessionEntryPair[] {
  return withAgentRosterFactsBatch(params.cfg, () =>
    selectSessionEntries({
      ...params,
      restrictProfileReferences: params.entryFilter !== undefined,
    }),
  ).entries;
}

const inventoryPrefixes = new WeakMap<object, string[]>();

function inventoryStamp([key, entry]: SessionEntryPair) {
  return JSON.stringify([key, entry.sessionId, entry.updatedAt]);
}

function stageInventoryPage(page: SessionToolInventoryPage, selection: SessionEntrySelection) {
  const start = selection.offset - page.pending.length;
  const accepted = start === 0 ? [] : inventoryPrefixes.get(page.scan);
  page.pending.push(...selection.entries.map(inventoryStamp));
  if (selection.offset === 0 && !selection.hasMore) {
    page.verify = () => selection.entries.length === selection.totalCount;
  }
  page.accept = (end) => {
    if (accepted && accepted.length === start) {
      for (let i = 0; i < end - start; i++) {
        accepted.push(page.pending[i]!);
      }
      inventoryPrefixes.set(page.scan, accepted);
    }
  };
}

export async function prepareSessionSearchIdentityNames(
  projection: SessionRowProjection,
  opts: SessionsListParams,
) {
  const { cfg, scope } = projection.state;
  const { agentId: scopedAgentId, ownerAgentIds } = scope(opts);
  const agentIds = scopedAgentId
    ? [scopedAgentId]
    : new Set([...ownerAgentIds, ...projection.residentAgentIds()]);
  const identities = await pMap(
    agentIds,
    (agentId) => resolveAssistantIdentityName({ cfg, agentId }),
    { concurrency: 4 },
  );
  return {
    cfg,
    names: new Map(identities.map(({ agentId, name }) => [agentId, name])),
  };
}

function createGlobalRequesterReader(
  projection: SessionRowProjection,
  runs: SessionListRowContext["subagentRuns"],
) {
  let parents: Map<string, { agentId: string; revision?: string } | undefined> | undefined;
  const readRequester = createSubagentReadRequesterResolver(projection.state.cfg);
  return (target: SelectionTarget) => {
    const run = runs.latestRunsByChildSessionKey.get(target.key);
    if (run && run.requesterSessionKey !== "global") {
      return undefined;
    }
    if (run?.requesterAgentId !== undefined) {
      return readRequester(run);
    }
    const { entry } = target;
    const parentId =
      entry.spawnedBySessionId ??
      (entry.parentSessionKey === "global" ? entry.parentSessionId : undefined);
    if (!parentId) {
      return readRequester({ requesterSessionKey: "global" });
    }
    if (!parents) {
      parents = new Map();
      for (const row of projection.selectEntries({ key: "global", sortBy: null })) {
        const id = row.entry.sessionId;
        parents.set(
          id,
          parents.has(id)
            ? undefined
            : { agentId: row.agentId, revision: row.entry.lifecycleRevision },
        );
      }
    }
    const parent = parents.get(parentId);
    return entry.parentSessionLifecycleRevision &&
      parent?.revision !== entry.parentSessionLifecycleRevision
      ? undefined
      : parent?.agentId;
  };
}

export function prepareProjectedSessionList(params: {
  projection: SessionRowProjection;
  opts: SessionsListParams;
  key?: string;
  candidateKeys?: ReadonlySet<string>;
  context?: GatewayRequestContext;
  client?: GatewayClient | null;
  now: number;
  metadataPrepared?: boolean;
  searchIdentities?: Awaited<ReturnType<typeof prepareSessionSearchIdentityNames>>;
  personalPins?: ReadonlyMap<string, number> | null;
  deviceFilter?: SessionListFilterParams["deviceFilter"];
  visibility?: WeakMap<object, boolean>;
  pageOnly?: boolean;
  modelSearchMayMatch?: (search: string) => boolean;
}) {
  const { projection, opts, key: exactKey, context, client, now } = params;
  if (params.searchIdentities && params.searchIdentities.cfg !== projection.state.cfg) {
    throw new Error("Session identity configuration changed while reading; retry the request");
  }
  const projectRun =
    context || opts.includeOwnerSessionCounts || opts.includeAgentActivity
      ? createVisibleActiveSessionRunProjector(
          projection.state.rowContext.projectedAgentRuns,
          undefined,
          context?.resolveGatewayContext,
          projection.physicalPaths,
        )
      : undefined;
  const presentation = prepareSessionRowPublication(projection, now)(
    client,
    projectRun,
  ).getPresentation();
  const ignoreSharedPins =
    params.pageOnly &&
    params.personalPins !== undefined &&
    (!opts.activeOnly || !params.personalPins?.size) &&
    (opts.sortBy ?? "updatedAt") === "updatedAt";
  const globalParent = opts.subagentRequesterAgentId?.trim().toLowerCase();
  const readRequester =
    globalParent !== undefined
      ? createGlobalRequesterReader(projection, presentation.rowContext.subagentRuns)
      : undefined;
  const prepared = prepareSessionRowSelection(projection, opts, {
    key: exactKey,
    candidateKeys: params.candidateKeys,
    now,
    rowContext: presentation.rowContext,
    metadataPrepared: params.metadataPrepared,
    ordered: true,
    ignoreSharedPins,
    modelSearchMayMatch: params.modelSearchMayMatch,
    candidateSessionIdsOrKeys: opts.activeOnly
      ? presentation.workingCandidateSessionIdsOrKeys()
      : undefined,
  });
  const identity = gatewayClientSessionCreator(client ?? null)?.id;
  const disclose = client === undefined ? undefined : presentation.sharing.entryFilter;
  const invited = presentation.sharing.sessionCap === "invited";
  const invitee = invited ? presentation.sharing.identity?.id : undefined;
  const visibility = disclose && !invited ? params.visibility : undefined;
  const { personalPins } = params;
  const personalPinRank = createPersonalSessionPinRank(personalPins, now);
  const entriesSorted =
    ignoreSharedPins || personalPins === undefined || (opts.sortBy ?? "updatedAt") !== "updatedAt";
  const readRun = prepared.readPartitions ? presentation.activeCandidate : presentation.active;
  const filters: SessionListFilterParams = {
    ...prepared,
    deviceFilter: params.deviceFilter,
    entries:
      ignoreSharedPins && personalPinRank && personalPins?.size
        ? function* (archived) {
            const pinned = new Map<string, SessionEntryPair>();
            if (archived !== true) {
              for (const key of personalPins.keys()) {
                const target = prepared.getTarget(key);
                if (target) {
                  const pair: SessionEntryPair = [key, target.entry];
                  if (personalPinRank(pair) > 0) {
                    pinned.set(key, pair);
                  }
                }
              }
              yield* sortAndLimitSessionEntries(
                [...pinned.values()],
                undefined,
                "updatedAt",
                personalPinRank,
              );
            }
            for (const pair of prepared.entries(archived)) {
              if (!pinned.has(pair[0])) {
                yield pair;
              }
            }
          }
        : prepared.entries,
    pageOnly: params.pageOnly && entriesSorted,
    subagentViewFor: opts.subagentView
      ? (key, includeDisplayDeadline) => {
          const target = prepared.getTarget(key)!;
          if (!isSubagentSessionKey(target.key)) {
            return undefined;
          }
          if (readRequester && readRequester(target) !== globalParent) {
            return undefined;
          }
          const { fields, directActive } = projectGatewaySessionRunState({
            visibleDescendantActivity: false,
            key: target.key,
            entry: target.entry,
            now,
            rowContext: presentation.rowContext,
          });
          const state = {
            ...fields,
            ...projectGatewaySessionActiveRun(presentation.activeCandidate(target), fields.status),
          };
          const working = state.status === "queued" || isUnfinishedSubagent(state);
          if (working && (!includeDisplayDeadline || directActive)) {
            return {
              view: "working",
              expiresAt: presentation.rowContext.subagentRuns.nextChangeAt(target.key, true),
            };
          }
          const work = presentation.subagentDescendants(
            target,
            projection.hasLogicalChildEntries(target),
          );
          return {
            view: working || work.active ? "working" : "finished",
            expiresAt: work.expiresAt,
          };
        }
      : undefined,
    identityNames: params.searchIdentities?.names,
    entriesSorted,
    personalPins: params.personalPins ?? undefined,
    personalPinRank,
    involvingActorId: opts.involvingMe ? identity : undefined,
    ownerFirstActorId: opts.ownerFirst ? identity : undefined,
    restrictProfileReferences: client !== undefined,
    viewerProfileId: identity,
    agentReplyFor(key) {
      const target = prepared.getTarget(key)!;
      const row = projection.capture({
        key: target.key,
        agentId: target.agentId,
        storePath: target.storeTarget.storePath,
      });
      const facts = row?.retainedDatabaseFacts;
      const reply = facts ? facts.transcriptAssistantMessage : row?.lastAssistantMessage;
      return reply && reply !== "unknown" ? { key: target.key, ...reply } : undefined;
    },
    projectActiveRun: projectRun ? (key) => readRun(prepared.getTarget(key)!)! : undefined,
    entryFilter:
      !disclose && opts.hasBoard === undefined && !opts.activeOnly
        ? undefined
        : (key, entry, row) => {
            let visible = visibility?.get(entry);
            if (visible === undefined && disclose) {
              const storeKey = row.storeKey ?? key;
              visible = disclose(
                storeKey,
                entry,
                invitee !== undefined &&
                  projection.hasMembership(
                    prepared.getTarget(key)!.storeTarget.storePath,
                    storeKey,
                    invitee,
                  ),
              );
              visibility?.set(entry, visible);
            }
            return (
              visible !== false &&
              (opts.hasBoard === undefined || row.hasBoard === opts.hasBoard) &&
              (!opts.activeOnly || presentation.working(prepared.getTarget(key)!))
            );
          },
  };
  return {
    prepared,
    presentation,
    filters,
    ownerRunningCounts: (selection: SessionEntrySelection) =>
      projectSessionOwnerRunningCounts(
        selection,
        projection,
        presentation,
        prepared.getTarget,
        now,
        opts.activeOnly,
      ),
  };
}

export async function listProjectedSessions(params: {
  projection: SessionRowProjection;
  opts: SessionsListParams;
  key?: string;
  context?: GatewayRequestContext;
  client?: GatewayClient | null;
  acceptsSerializedJson?: boolean;
  personalPins?: ReadonlyMap<string, number> | null;
  diagnostics?: SessionListDiagnostics;
  onResult?: (result: SessionsListResult) => void;
}): Promise<SessionsListResult> {
  const { projection, opts, key: exactKey, context, client, diagnostics } = params;
  const search = opts.search?.trim();
  const pageOnly =
    Boolean(search) && !params.acceptsSerializedJson && sessionToolListPages.has(opts);
  const archiveTitles =
    Boolean(search) &&
    projection.configRefresh &&
    opts.archived === true &&
    opts.searchTitlesOnly === true &&
    opts.hasBoard === undefined &&
    !opts.boardFace;
  const metadataOnly =
    archiveTitles || ((!search || /^agent:/i.test(search)) && opts.hasBoard === undefined);
  const selectionPreparation = {
    metadataOnly,
    prepareArchivedFacts: archiveTitles,
    includeCatalog: true,
    scope:
      metadataOnly &&
      (opts.rowMode === "sidebar" || archiveTitles) &&
      (opts.agentId || opts.configuredAgentsOnly) &&
      !opts.includeOwnerSessionCounts &&
      !opts.activeOnly &&
      !opts.subagentView
        ? { agentId: opts.agentId, configuredAgentsOnly: opts.configuredAgentsOnly }
        : undefined,
  };
  return projection.withSelectionPreparation(async (deviceFilter) => {
    const dirtyRowCount = projection.dirtyRowCount;
    const materializedBefore = projection.materializedCount;
    diagnostics?.mark("materialize");
    const waitStarted = performance.now();
    let yieldCount = 0;
    let searchIdentities: Awaited<ReturnType<typeof prepareSessionSearchIdentityNames>> | undefined;
    do {
      yieldCount++;
      await awaitSessionProjectionPreparation(
        projection.prepareSelection({ ...selectionPreparation, yieldForCatalog: true }),
        () => !projection.membershipPublished,
      );
      if (search && !opts.searchTitlesOnly) {
        searchIdentities = await prepareSessionSearchIdentityNames(projection, opts);
      }
    } while (
      yieldCount < 2 &&
      (projection.needsSelectionPreparation(selectionPreparation) ||
        (searchIdentities && searchIdentities.cfg !== projection.state.cfg))
    );
    let prepareSyncMs = 0;
    let facetYields = 0;
    const selectPage = () => {
      const started = performance.now();
      const syncCpu = diagnostics?.startSyncCpu();
      try {
        diagnostics?.mark("storeLoad");
        const now = Date.now();
        // One vocabulary decision per term per synchronous pass, shared by the identity check and
        // every partition walk; a resumed pass asks the projection again.
        const modelSearchMatches = new Map<string, boolean>();
        const modelSearchMayMatch = (term: string) => {
          let match = modelSearchMatches.get(term);
          if (match === undefined) {
            match = projection.modelSearchMayMatch(term);
            modelSearchMatches.set(term, match);
          }
          return match;
        };
        const list = prepareProjectedSessionList({
          deviceFilter,
          projection,
          opts,
          key: exactKey,
          context,
          client,
          now,
          searchIdentities,
          personalPins: params.personalPins,
          metadataPrepared: true,
          pageOnly,
          modelSearchMayMatch,
        });
        const { presentation, prepared, filters, ownerRunningCounts } = list;
        diagnostics?.mark("filterSetup");
        const inventory = sessionToolInventoryPages.get(opts);
        const select = (retained?: SessionListPartitionStore, invited?: boolean) =>
          withAgentRosterFactsBatch(prepared.cfg, () =>
            selectSessionEntries({
              ...filters,
              defaultLimit: 100,
              partitions: retained ? prepared.readPartitions?.() : undefined,
              retained,
              invited,
              yieldProfileFacets:
                facetYields < ACTIVITY_FACET_MAX_YIELDS && Boolean(opts.involvingProfileId),
            }),
          );
        const selection =
          exactKey === undefined && !pageOnly && !deviceFilter
            ? presentation.select(
                opts,
                select,
                params.personalPins,
                opts.involvingProfileId && hasStableActivityFacets(filters)
                  ? filters.profileIndex?.activityFacetRevision
                  : undefined,
                prepared.readPartitions !== undefined &&
                  (!opts.search || (archiveTitles && projection.configRefresh)),
                // A search whose matches depend only on rows and matched agent names reuses the
                // cached per-partition selection. Narrowed reads (label, key, candidates) have no
                // retained partitions and keep the lazy per-row walk.
                prepared.readPartitions
                  ? () =>
                      sessionListSearchRowIdentity(
                        opts,
                        searchIdentities?.names,
                        modelSearchMayMatch,
                      )
                  : undefined,
              )
            : select();
        return {
          filters,
          now,
          presentation,
          prepared,
          inventory,
          selection: withRunningAgents(ownerRunningCounts(selection), projection, list),
        };
      } finally {
        diagnostics?.finishSyncCpu("prepareThreadCpuMs", syncCpu);
        prepareSyncMs += performance.now() - started;
        if (diagnostics) {
          diagnostics.projection.prepareSyncMs = prepareSyncMs;
        }
        diagnostics?.mark("materialize");
      }
    };
    let page: ReturnType<typeof selectPage>;
    const read = (withReadySessionRows<SessionsListResult>).bind(
      undefined,
      projection,
      () => {
        page = search
          ? runWithMainThreadTask(
              getMainThreadTaskName() ?? "gateway",
              selectPage,
              "session-rows:search",
            )
          : selectPage();
        const queries: Lookup[] = [];
        for (const [key] of page.selection.entries) {
          const target = page.prepared.getTarget(key);
          if (target) {
            queries.push({
              agentId: target.agentId,
              key: target.key,
              storePath: target.storeTarget.storePath,
            });
          }
        }
        return queries;
      },
      () => {
        const resumed = performance.now();
        const { now, presentation, prepared, selection } = page;
        const { cfg, getTarget } = prepared;
        diagnostics?.mark("sharing");
        diagnostics?.mark("rows");
        const rowsStarted = performance.now();
        let syncCpu = diagnostics?.startSyncCpu();
        try {
          let activityExpiresAt = selection.activityExpiresAt ?? Infinity;
          let materializedRowCount = 0;
          projection.setArchivePageSize(selection.entries.length);
          const sessions: GatewaySessionRow[] = [];
          const rowOptions = [false, true].map((includeTranscriptFields) =>
            [false, true].map((isSentinel) => ({
              includeDerivedTitles: opts.includeDerivedTitles && includeTranscriptFields,
              includeLastMessage: opts.includeLastMessage && includeTranscriptFields,
              includeActivitySummary: opts.includeActivitySummary === true,
              rowMode: opts.rowMode,
              deferRuntimeSample:
                params.acceptsSerializedJson &&
                (opts.rowMode === "sidebar" || opts.ifRowsRevision !== undefined),
              personalPins: params.personalPins,
              omitSentinelChildren: opts.activeOnly && isSentinel,
              childArchiveFilter: opts.archived ?? false,
            })),
          );
          for (let index = 0; index < selection.entries.length; index++) {
            const [key] = selection.entries[index]!;
            const target = getTarget(key);
            if (!target) {
              continue;
            }
            const includeTranscriptFields =
              (!opts.includeDerivedTitles && !opts.includeLastMessage) ||
              index < SESSIONS_LIST_TRANSCRIPT_LIMIT + selection.ownerCount;
            const { row: sharedRow, record } = presentation.snapshot(
              {
                agentId: target.agentId,
                key: target.key,
                storePath: target.storeTarget.storePath,
              },
              rowOptions[Number(includeTranscriptFields)]![
                opts.activeOnly && sentinel(target.key) ? 1 : 0
              ]!,
            );
            if (!sharedRow || !record) {
              continue;
            }
            if (
              opts.subagentView === "working" &&
              sharedRow.hasActiveSubagentRun &&
              (sharedRow.subagentRunState === "paused" ||
                sharedRow.status === "queued" ||
                sharedRow.hasActiveRun)
            ) {
              activityExpiresAt = Math.min(
                activityExpiresAt,
                page.filters.subagentViewFor?.(key, true)?.expiresAt ?? Infinity,
              );
            }
            if ((record.materializedSequence ?? 0) > materializedBefore) {
              materializedRowCount++;
            }
            if (params.acceptsSerializedJson) {
              sessions.push(sharedRow);
            } else {
              const row = { ...sharedRow };
              bindSessionListRowRead(row, { projection, record, client });
              sessions.push(row);
            }
          }
          diagnostics?.mark("decoration");
          const result = buildSessionsListResult(
            prepared,
            {
              ...selection,
              ...(Number.isFinite(activityExpiresAt) ? { activityExpiresAt } : {}),
              now,
              storePath: prepared.storePath,
            },
            params.acceptsSerializedJson
              ? presentation.list(sessions, opts, params.personalPins)
              : { sessions },
            context?.getCommittedRuntimeConfig?.() ?? cfg,
            client,
          );
          if (!params.acceptsSerializedJson) {
            if (page.inventory && sessions.length === selection.entries.length) {
              stageInventoryPage(page.inventory, selection);
            }
            result.owners = result.owners?.slice();
            if (result.ownerSessionCounts) {
              result.ownerSessionCounts = result.ownerSessionCounts.map((count) => ({
                ...count,
              }));
            }
            if (result.people) {
              result.people = result.people.map((person) => ({ ...person }));
            }
          }
          if (client !== undefined) {
            result.defaults.modelSelectionTarget = resolveGatewayModelSelectionPolicy({
              callerScopes: client?.connect?.scopes ?? [],
              cfg,
            }).target;
          }
          diagnostics?.mark("visibilityRepair");
          if (diagnostics) {
            Object.assign(diagnostics.projection, {
              prepareSyncMs,
              rowSyncMs: performance.now() - rowsStarted,
              yieldWaitMs: resumed - waitStarted - prepareSyncMs,
              yieldCount,
              selectedRowCount: sessions.length,
              dirtyRowCount,
              materializedRowCount,
              reusedRowCount: sessions.length - materializedRowCount,
            });
          }
          diagnostics?.finishSyncCpu("rowThreadCpuMs", syncCpu);
          syncCpu = undefined;
          params.onResult?.(result);
          return result;
        } finally {
          diagnostics?.finishSyncCpu("rowThreadCpuMs", syncCpu);
        }
      },
      { selection: selectionPreparation },
    );
    for (;;) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof SessionListFacetsPending)) {
          throw error;
        }
        facetYields++;
        await yieldSessionListWork();
      }
    }
  }, opts.environmentId);
}

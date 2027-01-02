import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  SessionOwnerSessionCount,
  SessionsListParams,
} from "../../packages/gateway-protocol/src/index.js";
import { SessionRunStatusSchema } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { resolveConfiguredAgentIdSelector } from "../agents/agent-scope.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { resolveSessionModelIdentityRef } from "../agents/session-model-ref.js";
import {
  isSideChatEntry,
  MAX_SESSION_PARTICIPANTS,
  resolveSessionCreatorActor,
  sessionCreatorProfileId,
  wasArchivedWithMainChat,
} from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { isAcpSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { formatAgentRuntimeLabel } from "../shared/agent-runtime-display.js";
import { sessionActivityTimestamp } from "../shared/session-activity-timestamp.js";
import { formatGoalSummary } from "../shared/session-goal-display.js";
import { isSessionRunStateActive } from "../shared/session-run-state.js";
import {
  normalizeSessionSearchLiteral,
  normalizeSessionSearchTitleFromLiteral,
} from "../shared/session-search-text.js";
import type {
  SessionActivityPulse,
  SessionAgentActivity,
  SessionOwnerFacetIdentity,
} from "../shared/session-types.js";
import { deriveSessionUnread } from "../shared/session-unread.js";
import { readPreparedGatewayModelCatalogMetadata } from "./server-model-catalog-view.js";
import {
  projectSessionOwner,
  addSessionOwnerFacetIdentity,
  sortSessionOwnerFacet,
  resolveSessionProfileId,
  projectSessionPeople,
  projectSessionPeopleFacet,
  resolveSessionListProfileReference,
} from "./session-identity-projection.js";
import type { SessionEntryPair, SessionPinRank } from "./session-list-order.js";
import {
  addSessionListSearchModelFields,
  resolveSessionListSearchDisplayName,
} from "./session-list-search-fields.js";
import type {
  SessionListModelFactsLookup,
  SessionListTargetLookup,
} from "./session-list-target.js";
import type { SessionDeviceFilter } from "./session-row-placement-projection.types.js";
import type {
  SessionActorProfileIdentity,
  SessionListActiveRunProjector,
  SessionListRowContext,
  SessionListRowContextProvider,
} from "./session-utils-contracts.js";
import {
  isFinitePositiveTimestamp,
  matchesSessionArchiveFilter,
  resolveSessionChildOwners,
  sidebarChildPlacement,
} from "./session-utils-core.js";
import {
  resolveGatewaySessionDisplayName,
  resolveGatewaySessionKind,
  projectGatewaySessionRunState,
  resolveGatewaySessionGoal,
} from "./session-utils-display.js";
import type { SessionListModelCatalog, SessionsListResult } from "./session-utils.types.js";

export type SessionListFilteredEntries = {
  entries: SessionEntryPair[];
  ownerEntries: SessionEntryPair[];
  totalCount: number;
  ownerFacet: SessionOwnerFacetIdentity[];
  ownerSessionCounts?: SessionOwnerSessionCount[];
  unreadAgentIds?: string[];
  agentActivity?: SessionsListResult["agentActivity"];
  ownerSessionProfiles?: ReadonlyMap<string, string>;
  people?: SessionsListResult["people"];
  peopleCandidates?: ReadonlyMap<string, NonNullable<SessionsListResult["people"]>[number]>;
  peopleIncomplete?: boolean;
  peopleSessionCount?: number;
  activityExpiresAt?: number;
  activityPulse?: SessionActivityPulse;
  involvingProfileId?: string;
};

export type SessionEntrySelection = Omit<SessionListFilteredEntries, "ownerEntries"> & {
  ownerCount: number;
  limitApplied?: number;
  offset: number;
  nextOffset: number | null;
  hasMore: boolean;
};

export type SessionListFilterParams = {
  pageOnly?: boolean;
  deviceFilter?: SessionDeviceFilter;
  cfg: OpenClawConfig;
  entries: (archived: SessionsListParams["archived"]) => Iterable<SessionEntryPair>;
  entriesSorted?: boolean;
  sharedPinRank?: SessionPinRank;
  agentScoped?: boolean;
  personalPinRank?: SessionPinRank;
  personalPins?: ReadonlyMap<string, number>;
  getTarget: SessionListTargetLookup;
  agentReplyFor?: (key: string) => SessionAgentActivity["reply"];
  getModelFacts?: SessionListModelFactsLookup;
  modelSearchMayMatch?: (search: string) => boolean;
  modelCatalog?: SessionListModelCatalog | ModelCatalogEntry[];
  opts: SessionsListParams;
  now: number;
  userProfileIdentityById?: Map<string, SessionActorProfileIdentity | undefined>;
  configuredAgentIds: ReadonlySet<string>;
  identityNames?: ReadonlyMap<string, string>;
  getRowContext: SessionListRowContextProvider;
  entryFilter?: (
    key: string,
    entry: SessionEntry,
    target: NonNullable<ReturnType<SessionListTargetLookup>>,
  ) => boolean;
  restrictProfileReferences?: boolean;
  viewerProfileId?: string;
  involvingActorId?: string;
  ownerFirstActorId?: string;
  projectActiveRun?: SessionListActiveRunProjector;
  subagentViewFor?: (
    key: string,
    includeDisplayDeadline?: boolean,
  ) => { view: NonNullable<SessionsListParams["subagentView"]>; expiresAt: number } | undefined;
  involvementKeys: (profileId: string, personal: boolean) => ReadonlySet<string>;
  profileIndex?: {
    activityFacetRevision: object;
    references: (
      reference: string,
      visible: (pair: SessionEntryPair) => boolean,
    ) => Iterable<SessionEntryPair>;
    entries: (profileId: string) => Iterable<SessionEntryPair>;
  };
  profilePass?: { kind: "facets" } | { kind: "rows"; id: string | undefined };
  collectPeopleCandidates?: boolean;
};

export function resolveIndexedSessionListProfile(
  params: SessionListFilterParams,
  reference: string,
  index: NonNullable<SessionListFilterParams["profileIndex"]>,
) {
  const context = params.getRowContext();
  const identities = params.userProfileIdentityById ?? context.userProfileIdentityById;
  const projectOwner = context.identityProjection?.owner ?? projectSessionOwner;
  const projectPeople = context.identityProjection?.people ?? projectSessionPeople;
  const visible = ([key, entry]: SessionEntryPair) =>
    params.entryFilter?.(key, entry, expectDefined(params.getTarget(key), "selection row owner")) ??
    true;
  const viewerId =
    params.viewerProfileId && resolveSessionProfileId(params.viewerProfileId, identities);
  const checked = new Map<string, boolean>();
  const allowedProfileIds = params.restrictProfileReferences
    ? {
        has(id: string) {
          if (id === viewerId) {
            return true;
          }
          let allowed = checked.get(id);
          if (allowed === undefined) {
            allowed = false;
            for (const pair of index.entries(id)) {
              if (!visible(pair)) {
                continue;
              }
              const entry = pair[1];
              const owner = projectOwner(entry, identities, params.cfg, params.configuredAgentIds);
              if (
                projectPeople(entry, identities, owner?.actor).some((p) => p.identity.id === id)
              ) {
                allowed = true;
                break;
              }
            }
            checked.set(id, allowed);
          }
          return allowed;
        },
      }
    : undefined;
  const result = resolveSessionListProfileReference(
    reference,
    index.references(reference, visible),
    identities,
    allowedProfileIds,
  );
  if (!result.ok) {
    throw new Error("Person link is ambiguous. Use a longer profile ID in the Activity URL.");
  }
  return result.value;
}

function matchesSessionListSearch(fields: Array<string | undefined>, search: string): boolean {
  return fields.some(
    (field) => typeof field === "string" && normalizeSessionSearchLiteral(field).includes(search),
  );
}

const keyOnlyAgentSearch = new WeakMap<SessionEntry, string>();
const staticSearchFields = new WeakMap<
  object,
  { key: string; literal: string; titles: string; titleLiteralEnd: number; titleWordsEnd: number }
>();
const LITERAL_SEPARATOR = "A";
const TITLE_SEPARATOR = "\n";
const SESSION_SEARCH_STATUSES = SessionRunStatusSchema.anyOf.map((status) => status.const);

function sessionSearchRunStateTerms(search: string, titlesOnly: boolean) {
  const statuses =
    !titlesOnly && search
      ? SESSION_SEARCH_STATUSES.filter((status) => status.includes(search))
      : [];
  const live = !titlesOnly && Boolean(search) && "live running".includes(search);
  const idle = !titlesOnly && Boolean(search) && "idle".includes(search);
  return { statuses, live, idle, runState: live || idle || statuses.length > 0 };
}

/**
 * Identity of a free-text search whose matches depend only on the row and the matched agent
 * names, so per-partition results stay valid until the partition changes. Undefined when the
 * search can match run states or model facts, which change without a row change.
 */
export function sessionListSearchRowIdentity(
  opts: Pick<SessionsListParams, "search">,
  identityNames: ReadonlyMap<string, string | undefined> | undefined,
  modelSearchMayMatch: (search: string) => boolean,
): string | undefined {
  const search = normalizeSessionSearchLiteral(opts.search);
  if (
    !search ||
    sessionSearchRunStateTerms(search, false).runState ||
    search.startsWith("agent:") ||
    modelSearchMayMatch(search)
  ) {
    return undefined;
  }
  const agents: string[] = [];
  for (const [agentId, name] of identityNames ?? []) {
    if (matchesSessionListSearch([name], search)) {
      agents.push(agentId);
    }
  }
  return JSON.stringify(agents.toSorted());
}

function createActivityPulse(opts: SessionsListParams): SessionActivityPulse | undefined {
  const boundaries = opts.activityPulseBoundaries;
  if (!boundaries) {
    return undefined;
  }
  return {
    since: boundaries[0]!,
    until: boundaries[boundaries.length - 1]!,
    buckets: Array.from({ length: boundaries.length - 1 }, () => 0),
    sessions: 0,
    ...(opts.activeMinutes === undefined ? {} : { started: 0 }),
    running: 0,
  };
}

export function addAgentActivity(
  activity: Map<string, SessionAgentActivity>,
  agentId: string,
  reply?: SessionAgentActivity["reply"],
  workingKey?: string,
) {
  if (!reply && !workingKey) {
    return;
  }
  const item = activity.get(agentId) ?? { agentId };
  if (reply && (!item.reply || reply.timestamp > item.reply.timestamp)) {
    item.reply = reply;
  }
  if (workingKey) {
    (item.activeKeys ??= []).push(workingKey);
  }
  activity.set(agentId, item);
}

export function filterSessionEntries(
  params: SessionListFilterParams,
  window?: { offset: number; limit?: number; ownerLimit: number },
): SessionListFilteredEntries {
  const { cfg, opts, now, configuredAgentIds } = params;
  const profileRows = params.profilePass?.kind === "rows" ? params.profilePass : undefined;
  const facetsOnly = params.profilePass?.kind === "facets";
  let rowContext: SessionListRowContext | undefined;
  const getRowContext = () => (rowContext ??= params.getRowContext());
  const search = normalizeSessionSearchLiteral(opts.search);
  const activeMinutes =
    typeof opts.activeMinutes === "number" && Number.isFinite(opts.activeMinutes)
      ? Math.max(1, Math.floor(opts.activeMinutes))
      : undefined;
  const creatorId = normalizeOptionalString(opts.creatorId);
  const ownerId = normalizeOptionalString(opts.ownerId);
  const ownerFirstActorId = normalizeOptionalString(params.ownerFirstActorId);
  const activeCutoff = activeMinutes === undefined ? undefined : now - activeMinutes * 60_000;
  let activityExpiresAt = Infinity;
  const entries: SessionEntryPair[] = [];
  let totalCount = 0;
  const ownerEntries: SessionEntryPair[] = [];
  const ownerFacet = new Map<string, SessionOwnerFacetIdentity>();
  const agentActivity = opts.includeAgentActivity
    ? new Map<string, SessionAgentActivity>()
    : undefined;
  const unread = opts.unreadAgentsOnly ? new Set<string>() : undefined;
  const ownerSessionCounts = opts.includeOwnerSessionCounts
    ? new Map<string, SessionOwnerSessionCount>()
    : undefined;
  const ownerSessionProfiles = ownerSessionCounts ? new Map<string, string>() : undefined;
  const people = new Map<string, NonNullable<SessionsListResult["people"]>[number]>();
  let peopleSessionCount = 0;
  let peopleIncomplete = false;
  const activityPulse = createActivityPulse(opts);
  const pulsePeople = activityPulse && opts.includePeople ? new Set<string>() : undefined;
  const identities =
    params.userProfileIdentityById ?? new Map<string, SessionActorProfileIdentity | undefined>();
  const identityProjection = getRowContext().identityProjection;
  const projectOwner = identityProjection?.owner ?? projectSessionOwner;
  const projectPeople = identityProjection?.people ?? projectSessionPeople;
  const profileRelation = opts.profileRelation
    ? {
        ...opts.profileRelation,
        profileId: resolveSessionProfileId(opts.profileRelation.profileId, identities),
      }
    : undefined;
  const involvingActorId = normalizeOptionalString(params.involvingActorId);

  const visibleEntries: SessionEntryPair[] = [];
  if (opts.involvingProfileId && !profileRows) {
    for (const pair of params.entries("all")) {
      if (
        params.entryFilter?.(
          pair[0],
          pair[1],
          expectDefined(params.getTarget(pair[0]), "selection row owner"),
        ) ??
        true
      ) {
        visibleEntries.push(pair);
      }
    }
  }
  const allowedProfileIds =
    opts.involvingProfileId && !profileRows && params.restrictProfileReferences
      ? new Set<string>()
      : undefined;
  if (allowedProfileIds) {
    if (params.viewerProfileId) {
      allowedProfileIds.add(resolveSessionProfileId(params.viewerProfileId, identities));
    }
    for (const [, entry] of visibleEntries) {
      const owner = projectOwner(entry, identities, cfg, configuredAgentIds)?.actor;
      for (const person of projectPeople(entry, identities, owner)) {
        allowedProfileIds.add(person.identity.id);
      }
    }
  }
  const profileReference =
    opts.involvingProfileId && !profileRows
      ? resolveSessionListProfileReference(
          opts.involvingProfileId,
          visibleEntries,
          identities,
          allowedProfileIds,
        )
      : undefined;
  if (profileReference && !profileReference.ok) {
    throw new Error("Person link is ambiguous. Use a longer profile ID in the Activity URL.");
  }
  const selectedProfileId = profileRows?.id ?? profileReference?.value;

  const candidateEntries =
    opts.involvingProfileId && !profileRows
      ? visibleEntries.filter(([, entry]) => matchesSessionArchiveFilter(entry, opts.archived))
      : params.entries(opts.archived);
  const includeGlobal = opts.includeGlobal === true;
  const includeUnknown = opts.includeUnknown === true;
  const spawnedBy = typeof opts.spawnedBy === "string" ? opts.spawnedBy : "";
  const label = normalizeOptionalString(opts.label) ?? "";
  const boardFace = opts.boardFace;
  let agentFilter: string | false = false;
  if (!params.agentScoped && typeof opts.agentId === "string") {
    if (opts.agentId.trim()) {
      const resolved = resolveConfiguredAgentIdSelector(cfg, opts.agentId);
      if (resolved === undefined) {
        throw new Error(`Unknown agent id "${opts.agentId}"`);
      }
      agentFilter = resolved;
    } else {
      agentFilter = normalizeAgentId(opts.agentId);
    }
  }
  const titleSearch = search && normalizeSessionSearchTitleFromLiteral(search);
  const titlesOnly = opts.searchTitlesOnly === true;
  const modelSeparator = titlesOnly ? -1 : search.indexOf("/");
  const searchModelProvider = modelSeparator > 0 ? search.slice(0, modelSeparator) : "";
  const searchModelId = modelSeparator > 0 ? search.slice(modelSeparator + 1) : "";
  const searchExactModel =
    Boolean(searchModelProvider && searchModelId) &&
    searchModelProvider.trimEnd() === searchModelProvider &&
    searchModelId.trimStart() === searchModelId;
  const {
    statuses: searchStatus,
    live: searchLive,
    idle: searchIdle,
    runState: searchRunState,
  } = sessionSearchRunStateTerms(search, titlesOnly);
  let identityMatches: Map<string, boolean> | undefined;
  let modelMatches: Map<string, boolean> | undefined;
  let runtimeMatches: Map<string, boolean> | undefined;
  let sourceMatches: Map<object, boolean> | undefined;
  const keySearch = search.startsWith("agent:");
  let searchModels = keySearch ? false : undefined;
  const matchesModelRefs = (
    key: string,
    read: () => Array<Parameters<typeof addSessionListSearchModelFields>[1]>,
  ) => {
    let modelMatch = modelMatches?.get(key);
    if (modelMatch === undefined) {
      const models: Array<string | undefined> = [];
      for (const identity of read()) {
        addSessionListSearchModelFields(models, identity);
      }
      modelMatch = matchesSessionListSearch(models, search);
      (modelMatches ??= new Map()).set(key, modelMatch);
    }
    return modelMatch;
  };
  const matchesSearch = search
    ? (
        key: string,
        entry: SessionEntry,
        target: NonNullable<ReturnType<SessionListTargetLookup>>,
      ): boolean => {
        if (
          searchExactModel &&
          searchModelProvider === entry.modelProvider &&
          searchModelId === entry.model
        ) {
          return true;
        }
        const storeKey = target.storeKey ?? key;
        const revision = entry.goal ? entry : (target.selectionFactsRevision ?? entry);
        let fields = staticSearchFields.get(revision);
        if (!fields || fields.key !== storeKey) {
          const titleLabel = normalizeSessionSearchLiteral(entry.label);
          const titleFields = [
            titleLabel,
            normalizeSessionSearchLiteral(entry.subject),
            normalizeSessionSearchLiteral(resolveSessionListSearchDisplayName(storeKey, entry)),
            titleLabel
              ? ""
              : normalizeSessionSearchLiteral(resolveGatewaySessionDisplayName(storeKey, entry)),
          ];
          const literal = titleFields.join(LITERAL_SEPARATOR);
          const titles = titleFields
            .map(normalizeSessionSearchTitleFromLiteral)
            .join(TITLE_SEPARATOR);
          fields = {
            key: storeKey,
            literal,
            titles,
            titleLiteralEnd: literal.length,
            titleWordsEnd: titles.length,
          };
          staticSearchFields.set(revision, fields);
        }
        if (!titlesOnly && fields.literal.length === fields.titleLiteralEnd) {
          const category = normalizeSessionSearchLiteral(entry.category);
          const rawFields = [entry.sessionId, resolveGatewaySessionKind(storeKey, entry)];
          addSessionListSearchModelFields(rawFields, {
            provider: entry.modelProvider,
            model: entry.model,
          });
          const goal = entry.goal && resolveGatewaySessionGoal(entry, now);
          if (goal) {
            rawFields.push(
              `${goal.objective} ${goal.status} ${formatGoalSummary(goal)} ${goal.lastStatusNote ?? ""}`,
            );
          }
          fields.literal +=
            LITERAL_SEPARATOR +
            category +
            LITERAL_SEPARATOR +
            rawFields.map(normalizeSessionSearchLiteral).join(LITERAL_SEPARATOR);
          fields.titles += TITLE_SEPARATOR + normalizeSessionSearchTitleFromLiteral(category);
          const foldedKey = normalizeSessionSearchLiteral(storeKey);
          if (
            foldedKey === storeKey &&
            !fields.literal.includes("agent:") &&
            !fields.titles.includes("agent")
          ) {
            keyOnlyAgentSearch.set(entry, storeKey);
          }
          fields.literal += LITERAL_SEPARATOR + foldedKey;
        }
        if (titlesOnly) {
          const literalIndex = fields.literal.indexOf(search);
          if (literalIndex >= 0 && literalIndex < fields.titleLiteralEnd) {
            return true;
          }
          const titleIndex = titleSearch ? fields.titles.indexOf(titleSearch) : -1;
          return titleIndex >= 0 && titleIndex < fields.titleWordsEnd;
        }
        if (
          fields.literal.includes(search) ||
          (titleSearch && fields.titles.includes(titleSearch))
        ) {
          return true;
        }
        const agentId = target.agentId;
        if (searchRunState) {
          const active = params.projectActiveRun?.(key, entry, agentId);
          if (active?.active ? searchLive : active?.active === false && searchIdle) {
            return true;
          }
          if (searchStatus.length || (!active && searchLive)) {
            const status = active?.active
              ? (active.status ?? "running")
              : projectGatewaySessionRunState({
                  key: storeKey,
                  entry,
                  now,
                  rowContext: getRowContext(),
                }).fields.status;
            if (
              status &&
              (searchStatus.includes(status) ||
                (!active && searchLive && isSessionRunStateActive({ status })))
            ) {
              return true;
            }
          }
        }
        let identityMatch = identityMatches?.get(agentId);
        if (identityMatch === undefined) {
          identityMatch = matchesSessionListSearch([params.identityNames?.get(agentId)], search);
          (identityMatches ??= new Map()).set(agentId, identityMatch);
        }
        if (identityMatch) {
          return true;
        }
        searchModels ??= expectDefined(
          params.modelSearchMayMatch,
          "prepared search model vocabulary",
        )(search);
        if (!searchModels) {
          return false;
        }
        if (!entry.modelProvider?.trim() || !entry.model?.trim()) {
          const subagentRun = getRowContext().subagentRuns.getSessionDisplayFacts(storeKey);
          const modelKey = JSON.stringify([
            "resolved",
            agentId,
            entry.modelProvider,
            entry.model,
            subagentRun?.model,
            entry.providerOverride,
            entry.modelOverride,
            entry.modelOverrideRouteResolution,
            entry.modelOverrideFallbackOriginProvider,
            entry.modelOverrideFallbackOriginModel,
          ]);
          if (
            matchesModelRefs(modelKey, () => [
              resolveSessionModelIdentityRef(cfg, entry, agentId, subagentRun?.model, {
                allowPluginNormalization: false,
                manifestPlugins: readPreparedGatewayModelCatalogMetadata(
                  params.modelCatalog instanceof Map ? params.modelCatalog.get(agentId) : undefined,
                ),
                configuredDefaultModelByAgent: getRowContext().configuredDefaultModelByAgent,
              }),
            ])
          ) {
            return true;
          }
        }
        const source = expectDefined(params.getModelFacts, "prepared search row model facts")(key);
        const cachedSourceMatch = sourceMatches?.get(source);
        if (cachedSourceMatch !== undefined) {
          return cachedSourceMatch;
        }
        const modelKey = JSON.stringify([
          "prepared",
          agentId,
          source.selectedModel?.provider,
          source.selectedModel?.model,
          source.rowModelIdentity.provider,
          source.rowModelIdentity.model,
        ]);
        let matched = matchesModelRefs(modelKey, () => [
          source.selectedModel ?? {},
          isAcpSessionKey(storeKey) && !source.selectedModel ? {} : source.rowModelIdentity,
        ]);
        if (!matched) {
          const runtimeLabel = formatAgentRuntimeLabel(source.thinkingProjection.agentRuntime);
          let runtimeMatch = runtimeMatches?.get(runtimeLabel);
          if (runtimeMatch === undefined) {
            runtimeMatch = matchesSessionListSearch([runtimeLabel], search);
            (runtimeMatches ??= new Map()).set(runtimeLabel, runtimeMatch);
          }
          matched = runtimeMatch;
        }
        (sourceMatches ??= new Map()).set(source, matched);
        return matched;
      }
    : undefined;
  const personalKeys = involvingActorId && params.involvementKeys(involvingActorId, true);
  const relationKeys =
    profileRelation?.relationship === "involving"
      ? params.involvementKeys(profileRelation.profileId, false)
      : undefined;

  const canStopAtExpiredActivity =
    window !== undefined &&
    params.entriesSorted === true &&
    opts.sortBy === "activity" &&
    !params.personalPins?.size;
  const searchBeforeDisclosure =
    (params.entryFilter !== undefined || keySearch) &&
    !opts.involvingProfileId &&
    !facetsOnly &&
    !searchRunState &&
    !opts.subagentView &&
    opts.snoozedOnly !== true &&
    !params.personalPins?.size
      ? matchesSearch
      : undefined;
  const canRejectByKey =
    keySearch &&
    searchBeforeDisclosure &&
    !titlesOnly &&
    !matchesSessionListSearch(Array.from(params.identityNames?.values() ?? []), search);
  for (const pair of candidateEntries) {
    const key = pair[0];
    const entry = pair[1];
    const searchActivityExpiry =
      matchesSearch && activeMinutes !== undefined && !profileRows
        ? (opts.sortBy === "activity" ? sessionActivityTimestamp(entry) : (entry.updatedAt ?? 0)) +
          activeMinutes * 60_000
        : undefined;
    if (
      searchActivityExpiry !== undefined &&
      searchActivityExpiry < now &&
      !opts.subagentView &&
      opts.snoozedOnly !== true &&
      !params.personalPins?.size
    ) {
      if (canStopAtExpiredActivity) {
        break;
      }
      continue;
    }
    if (
      profileRows &&
      activeCutoff !== undefined &&
      (opts.sortBy === "activity" ? sessionActivityTimestamp(entry) : (entry.updatedAt ?? 0)) <
        activeCutoff
    ) {
      continue;
    }
    if (
      opts.requireLastInteraction === true &&
      (!isFinitePositiveTimestamp(entry.lastInteractionAt) ||
        normalizeOptionalString(entry.heartbeatIsolatedBaseSessionKey))
    ) {
      continue;
    }
    if ((label && entry.label !== label) || (boardFace && entry.boardFace !== boardFace)) {
      continue;
    }
    if (opts.projectId !== undefined && entry.projectId !== opts.projectId) {
      continue;
    }
    if (
      opts.workspaceDir !== undefined &&
      (entry.spawnedCwd ?? entry.spawnedWorkspaceDir) !== opts.workspaceDir
    ) {
      continue;
    }
    if (opts.group !== undefined && (entry.category ?? "") !== opts.group) {
      continue;
    }
    if (canRejectByKey && keyOnlyAgentSearch.get(entry) === key && !key.includes(search)) {
      continue;
    }
    const target = expectDefined(params.getTarget(key), "selection row owner");
    const { selection } = target;
    const storeKey = target.storeKey ?? key;
    if (
      selection.isCronRun ||
      (opts.excludeCron === true && (selection.isCron || entry.createdVia === "cron")) ||
      (opts.excludeCronKeys === true && selection.isCron) ||
      (opts.excludeSystem === true && selection.isSystem) ||
      (opts.excludeDock === true && selection.isDock) ||
      (opts.excludeSideChats === true &&
        isSideChatEntry(entry) &&
        (entry.archivedAt === undefined ||
          (wasArchivedWithMainChat(entry) &&
            params.getTarget(entry.parentSessionKey ?? "")?.entry.archivedAt !== undefined))) ||
      (opts.excludeSubagents === true && selection.isSubagent) ||
      (opts.excludeSubagentKeys === true && isSubagentSessionKey(storeKey)) ||
      (!includeGlobal && storeKey === "global") ||
      (!includeUnknown && storeKey === "unknown") ||
      (agentFilter && storeKey !== "global" && target.agentId !== agentFilter) ||
      selection.isPhantom
    ) {
      continue;
    }
    const earlySearch = searchBeforeDisclosure && (titlesOnly || searchModels === false);
    if (earlySearch && !searchBeforeDisclosure(key, entry, target)) {
      continue;
    }
    if (
      (!opts.involvingProfileId || profileRows) &&
      params.entryFilter?.(key, entry, target) === false
    ) {
      continue;
    }
    if (params.deviceFilter && !params.deviceFilter.matches(entry)) {
      continue;
    }
    if (spawnedBy) {
      if (storeKey === "unknown" || storeKey === "global") {
        continue;
      }
      const keepSpawned =
        (opts.sidebarChildren ? sidebarChildPlacement(entry, spawnedBy) : undefined) ??
        resolveSessionChildOwners({
          key,
          entry,
          now,
          subagentRuns: getRowContext().subagentRuns,
        }).includes(spawnedBy);
      if (!keepSpawned) {
        continue;
      }
    }
    if (opts.subagentView) {
      const work = params.subagentViewFor?.(key);
      activityExpiresAt = Math.min(activityExpiresAt, work?.expiresAt ?? Infinity);
      if (work?.view !== opts.subagentView) {
        continue;
      }
    }
    const snoozedUntil = entry.snoozedUntil ?? 0;
    if (opts.snoozedOnly === true && snoozedUntil <= now) {
      continue;
    }
    if (snoozedUntil > now && (opts.snoozedOnly === true || params.personalPins?.has(key))) {
      activityExpiresAt = Math.min(activityExpiresAt, snoozedUntil - 1);
    }
    if (
      opts.pinned !== undefined &&
      (params.personalPinRank
        ? params.personalPinRank(pair) > 0
        : selection.pinnedAt !== undefined) !== opts.pinned
    ) {
      continue;
    }
    if (!earlySearch && matchesSearch && !matchesSearch(key, entry, target)) {
      continue;
    }
    if (activeMinutes !== undefined && !profileRows) {
      const expiresAt =
        searchActivityExpiry ??
        (opts.sortBy === "activity" ? sessionActivityTimestamp(entry) : (entry.updatedAt ?? 0)) +
          activeMinutes * 60_000;
      if (expiresAt < now) {
        if (canStopAtExpiredActivity) {
          break;
        }
        continue;
      }
      activityExpiresAt = Math.min(activityExpiresAt, expiresAt);
    }
    if (profileRelation?.relationship === "created") {
      const createdProfileId = sessionCreatorProfileId(entry.createdActor);
      if (
        !createdProfileId ||
        resolveSessionProfileId(createdProfileId, identities) !== profileRelation.profileId
      ) {
        continue;
      }
    }
    if (profileRelation?.relationship === "involving" && !relationKeys?.has(key)) {
      continue;
    }
    const effectiveOwner =
      (!params.pageOnly &&
        (!unread ||
          opts.includeOwnerSessionCounts ||
          opts.includePeople ||
          opts.involvingProfileId)) ||
      ownerId ||
      profileRelation?.relationship === "owned"
        ? projectOwner(entry, identities, cfg, configuredAgentIds)?.actor
        : undefined;
    if (
      profileRelation?.relationship === "owned" &&
      (effectiveOwner?.identity?.type !== "profile" ||
        effectiveOwner.identity.id !== profileRelation.profileId)
    ) {
      continue;
    }
    if (!unread && !params.pageOnly && !profileRows && effectiveOwner) {
      addSessionOwnerFacetIdentity(ownerFacet, effectiveOwner);
    }
    if (creatorId && resolveSessionCreatorActor(entry.createdActor)?.id !== creatorId) {
      continue;
    }
    if (ownerId && effectiveOwner?.id !== ownerId) {
      continue;
    }
    if (personalKeys && !personalKeys.has(key)) {
      continue;
    }
    if (opts.includePeople || opts.involvingProfileId) {
      const associated = projectPeople(entry, identities, effectiveOwner);
      if (!profileRows) {
        peopleSessionCount += 1;
        peopleIncomplete ||=
          (entry.participantCount ?? entry.participants?.length ?? 0) >= MAX_SESSION_PARTICIPANTS ||
          entry.participants?.some((participant) => participant.identity.type === "legacy") ===
            true;
        for (const person of associated) {
          const existing = people.get(person.identity.id);
          if (existing) {
            existing.identity = person.identity;
            existing.label = person.label;
            existing.avatarUrl = person.avatarUrl;
            existing.sessionCount += 1;
          } else {
            people.set(person.identity.id, { ...person, sessionCount: 1 });
          }
        }
      }
      if (opts.involvingProfileId) {
        if (!associated.some((person) => person.identity.id === selectedProfileId)) {
          continue;
        }
      }
      if (pulsePeople) {
        for (const person of associated) {
          pulsePeople.add(person.identity.id);
        }
      }
    }
    if (facetsOnly) {
      continue;
    }
    if (
      ownerSessionCounts &&
      !selection.isSubagent &&
      entry.archivedAt === undefined &&
      effectiveOwner?.identity?.type === "profile"
    ) {
      const profileId = effectiveOwner.identity.id;
      const counts = ownerSessionCounts.get(profileId) ?? { profileId, open: 0, running: 0 };
      counts.open += 1;
      ownerSessionProfiles!.set(key, profileId);
      ownerSessionCounts.set(profileId, counts);
    }
    if (agentActivity && entry.archivedAt === undefined) {
      addAgentActivity(
        agentActivity,
        target.agentId,
        selection.isSystem || selection.isSubagent ? undefined : params.agentReplyFor?.(key),
        opts.activeOnly ? storeKey : undefined,
      );
    }
    if (activityPulse) {
      const agentId = target.agentId;
      activityPulse.sessions += 1;
      activityPulse.running += Number(
        params.projectActiveRun?.(key, entry, agentId)?.active === true,
      );
      if (activityPulse.started !== undefined && activeCutoff !== undefined) {
        activityPulse.started += Number(
          entry.createdAt !== undefined && entry.createdAt >= activeCutoff,
        );
      }
      const activityTs = sessionActivityTimestamp(entry);
      if (activityTs >= activityPulse.since && activityTs < activityPulse.until) {
        const bucket = opts.activityPulseBoundaries!.findLastIndex(
          (boundary) => boundary <= activityTs,
        );
        activityPulse.buckets[bucket] = (activityPulse.buckets[bucket] ?? 0) + 1;
      }
    }
    if (unread) {
      if (entry.archivedAt === undefined && deriveSessionUnread(entry)) {
        unread.add(target.agentId);
      }
      continue;
    }
    if (
      ownerFirstActorId &&
      effectiveOwner?.identity?.type === "profile" &&
      effectiveOwner.identity.id === ownerFirstActorId &&
      (!window || ownerEntries.length < window.ownerLimit)
    ) {
      ownerEntries.push(pair);
    }
    if (
      !window ||
      (totalCount >= window.offset && (window.limit === undefined || entries.length < window.limit))
    ) {
      entries.push(pair);
    }
    totalCount++;
    if (
      params.pageOnly &&
      window?.limit !== undefined &&
      totalCount > window.offset + window.limit
    ) {
      break;
    }
  }

  params.deviceFilter?.assertReady();
  const facet =
    opts.includePeople && !facetsOnly && !profileRows && !params.collectPeopleCandidates
      ? projectSessionPeopleFacet(people, selectedProfileId)
      : undefined;
  if (activityPulse && pulsePeople) {
    activityPulse.people = pulsePeople.size;
  }
  return {
    entries,
    ownerEntries,
    totalCount,
    ownerFacet: sortSessionOwnerFacet(ownerFacet),
    ...(agentActivity ? { agentActivity: [...agentActivity.values()] } : {}),
    ...(unread ? { unreadAgentIds: [...unread].toSorted() } : {}),
    ...(ownerSessionCounts
      ? {
          ownerSessionProfiles,
          ownerSessionCounts: [...ownerSessionCounts.values()].toSorted((a, b) =>
            a.profileId.localeCompare(b.profileId),
          ),
        }
      : {}),
    involvingProfileId: selectedProfileId,
    ...(Number.isFinite(activityExpiresAt) ? { activityExpiresAt } : {}),
    ...(activityPulse ? { activityPulse } : {}),
    ...(opts.includePeople && !profileRows
      ? {
          ...(facet ? { people: facet.people } : { peopleCandidates: people }),
          peopleIncomplete: peopleIncomplete || facet?.overflow === true,
          peopleSessionCount,
        }
      : {}),
  };
}

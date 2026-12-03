import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  SessionOwnerSessionCount,
  SessionsListParams,
} from "../../packages/gateway-protocol/src/index.js";
import { SessionRunStatusSchema } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { resolveSessionModelIdentityRef } from "../agents/session-model-ref.js";
import {
  MAX_SESSION_PARTICIPANTS,
  resolveSessionCreatorActor,
  sessionCreatorProfileId,
} from "../config/sessions/session-entry-provenance.js";
import { isPinnableSessionEntry } from "../config/sessions/session-pin-policy.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { formatAgentRuntimeLabel } from "../shared/agent-runtime-display.js";
import { sessionActivityTimestamp } from "../shared/session-activity-timestamp.js";
import { formatGoalSummary } from "../shared/session-goal-display.js";
import { isSessionRunStateActive } from "../shared/session-run-state.js";
import {
  normalizeSessionSearchLiteral,
  normalizeSessionSearchText,
} from "../shared/session-search-text.js";
import type { SessionActivityPulse, SessionOwnerFacetIdentity } from "../shared/session-types.js";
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
import { identity as physicalRowIdentity, type EntryRow } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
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
} from "./session-utils-core.js";
import {
  resolveGatewaySessionDisplayName,
  resolveGatewaySessionKind,
  projectGatewaySessionRunState,
  projectGatewaySessionActiveRun,
  projectSessionChildContribution,
  resolveGatewaySessionGoal,
} from "./session-utils-display.js";
import type { SessionListModelCatalog, SessionsListResult } from "./session-utils.types.js";

export type SessionListFilteredEntries = {
  entries: SessionEntryPair[];
  ownerEntries: SessionEntryPair[];
  totalCount: number;
  ownerFacet: SessionOwnerFacetIdentity[];
  ownerSessionCounts?: SessionOwnerSessionCount[];
  ownerSessionProfiles?: ReadonlyMap<string, string>;
  people?: SessionsListResult["people"];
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
  cfg: OpenClawConfig;
  entries: (archived: SessionsListParams["archived"]) => Iterable<SessionEntryPair>;
  entriesSorted?: boolean;
  personalPinRank?: SessionPinRank;
  personalPins?: ReadonlyMap<string, number>;
  getTarget: SessionListTargetLookup;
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
  /** Includes the caller in person-link resolution even without visible session associations. */
  viewerProfileId?: string;
  involvingActorId?: string;
  ownerFirstActorId?: string;
  projectActiveRun?: SessionListActiveRunProjector;
  subagentViewFor?: (
    key: string,
    includeDisplayDeadline?: boolean,
  ) => { view: NonNullable<SessionsListParams["subagentView"]>; expiresAt: number } | undefined;
  involvementKeys: (profileId: string, personal: boolean) => ReadonlySet<string>;
};

function matchesSessionListSearch(fields: Array<string | undefined>, search: string): boolean {
  return fields.some(
    (field) => typeof field === "string" && normalizeSessionSearchLiteral(field).includes(search),
  );
}

// Search follows the committed entry and physical key; weak keys release retired revisions.
const staticSearchFields = new WeakMap<
  SessionEntry,
  { key: string; literal: string[]; titles: string[] }
>();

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

export function filterSessionEntries(
  params: SessionListFilterParams,
  window?: { offset: number; limit?: number; ownerLimit: number },
): SessionListFilteredEntries {
  const { cfg, opts, now, configuredAgentIds } = params;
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

  // Person references resolve before candidate filters; ordinary reads need no roster copy.
  const visibleEntries: SessionEntryPair[] = [];
  if (opts.involvingProfileId) {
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
    opts.involvingProfileId && params.restrictProfileReferences ? new Set<string>() : undefined;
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
  const profileReference = opts.involvingProfileId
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
  const selectedProfileId = profileReference?.value;

  const candidateEntries = opts.involvingProfileId
    ? visibleEntries.filter(([, entry]) => matchesSessionArchiveFilter(entry, opts.archived))
    : params.entries(opts.archived);
  const includeGlobal = opts.includeGlobal === true;
  const includeUnknown = opts.includeUnknown === true;
  const spawnedBy = typeof opts.spawnedBy === "string" ? opts.spawnedBy : "";
  const label = normalizeOptionalString(opts.label) ?? "";
  const boardFace = opts.boardFace;
  const agentFilter = typeof opts.agentId === "string" ? normalizeAgentId(opts.agentId) : "";
  // Excluded rows must not participate in search or ownership resolution.
  const titleSearch = search && normalizeSessionSearchText(search);
  const matchesLiteralField = (field: string) => field.includes(search);
  const matchesTitleField = (field: string) => field.includes(titleSearch);
  const searchRunState =
    search &&
    [...SessionRunStatusSchema.anyOf.map((status) => status.const), "live running", "idle"].some(
      (status) => status.includes(search),
    );
  let identityMatches: Map<string, boolean> | undefined;
  let modelMatches: Map<string, boolean> | undefined;
  let runtimeMatches: Map<string, boolean> | undefined;
  let searchModels: boolean | undefined;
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
        const storeKey = target.storeKey ?? key;
        if (opts.searchTitlesOnly) {
          return [
            entry.label,
            entry.subject,
            resolveSessionListSearchDisplayName(storeKey, entry),
            resolveGatewaySessionDisplayName(storeKey, entry),
          ].some(
            (title) =>
              normalizeSessionSearchLiteral(title).includes(search) ||
              Boolean(titleSearch && normalizeSessionSearchText(title).includes(titleSearch)),
          );
        }
        let fields = staticSearchFields.get(entry);
        if (!fields || fields.key !== storeKey) {
          const titles = [
            entry.label,
            entry.subject,
            entry.category,
            resolveSessionListSearchDisplayName(storeKey, entry),
            resolveGatewaySessionDisplayName(storeKey, entry),
          ];
          const rawFields = [
            storeKey,
            entry.sessionId,
            ...titles,
            resolveGatewaySessionKind(storeKey, entry),
          ];
          addSessionListSearchModelFields(rawFields, {
            provider: entry.modelProvider,
            model: entry.model,
          });
          // Goal search uses entry usage, not elapsed time or display-only timestamps.
          const goal = entry.goal && resolveGatewaySessionGoal(entry, now);
          if (goal) {
            rawFields.push(
              `${goal.objective} ${goal.status} ${formatGoalSummary(goal)} ${goal.lastStatusNote ?? ""}`,
            );
          }
          fields = {
            key: storeKey,
            // Both matchers run only for nonempty queries; empty fields can never match.
            literal: rawFields.map(normalizeSessionSearchLiteral).filter(Boolean),
            titles: titles.map(normalizeSessionSearchText).filter(Boolean),
          };
          staticSearchFields.set(entry, fields);
        }
        if (
          fields.literal.some(matchesLiteralField) ||
          (titleSearch && fields.titles.some(matchesTitleField))
        ) {
          return true;
        }
        const agentId = target.agentId;
        if (searchRunState) {
          const run = projectGatewaySessionRunState({
            key: storeKey,
            entry,
            now,
            rowContext: getRowContext(),
          }).fields;
          const active = params.projectActiveRun?.(key, entry, agentId);
          const state = projectGatewaySessionActiveRun(active, run.status);
          if (
            matchesSessionListSearch(
              [
                state.status,
                isSessionRunStateActive(state)
                  ? "live running"
                  : state.hasActiveRun === false
                    ? "idle"
                    : undefined,
              ],
              search,
            )
          ) {
            return true;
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
        searchModels ??=
          search.startsWith("agent:") ||
          expectDefined(params.modelSearchMayMatch, "prepared search model vocabulary")(search);
        if (!searchModels) {
          return false;
        }
        // Derived model aliases are not agent-key matches.
        if (!search.startsWith("agent:")) {
          const subagentRun = getRowContext().subagentRuns.getSessionDisplayFacts(storeKey);
          // These are exactly the persisted inputs consumed by the identity resolver.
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
        if (!search.startsWith("agent:")) {
          const modelKey = JSON.stringify([
            "prepared",
            agentId,
            source.selectedModel?.provider,
            source.selectedModel?.model,
            source.rowModelIdentity.provider,
            source.rowModelIdentity.model,
          ]);
          if (
            matchesModelRefs(modelKey, () => [source.selectedModel ?? {}, source.rowModelIdentity])
          ) {
            return true;
          }
        }
        const runtimeLabel = formatAgentRuntimeLabel(source.thinkingProjection.agentRuntime);
        let runtimeMatch = runtimeMatches?.get(runtimeLabel);
        if (runtimeMatch === undefined) {
          runtimeMatch = matchesSessionListSearch([runtimeLabel], search);
          (runtimeMatches ??= new Map()).set(runtimeLabel, runtimeMatch);
        }
        return runtimeMatch;
      }
    : undefined;
  const personalKeys = involvingActorId && params.involvementKeys(involvingActorId, true);
  const relationKeys =
    profileRelation?.relationship === "involving"
      ? params.involvementKeys(profileRelation.profileId, false)
      : undefined;

  // Activity pages run newest first. Partition scans can visit newer rows later.
  // A snoozed personal pin can set the next refresh even after its session ages out.
  const canStopAtExpiredActivity =
    window !== undefined &&
    params.entriesSorted === true &&
    opts.sortBy === "activity" &&
    !params.personalPins?.size;
  for (const pair of candidateEntries) {
    const key = pair[0];
    const entry = pair[1];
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
    const target = expectDefined(params.getTarget(key), "selection row owner");
    const { selection } = target;
    const storeKey = target.storeKey ?? key;
    if (
      selection.isCronRun ||
      (opts.excludeCron === true && selection.isCron) ||
      (opts.excludeSystem === true && selection.isSystem) ||
      (opts.excludeDock === true && selection.isDock) ||
      (opts.excludeSubagents === true && selection.isSubagent) ||
      (!includeGlobal && storeKey === "global") ||
      (!includeUnknown && storeKey === "unknown")
    ) {
      continue;
    }
    if (agentFilter && storeKey !== "global" && target.agentId !== agentFilter) {
      continue;
    }
    if (selection.isPhantom) {
      continue;
    }
    if (!opts.involvingProfileId && params.entryFilter?.(key, entry, target) === false) {
      continue;
    }
    if (spawnedBy) {
      if (storeKey === "unknown" || storeKey === "global") {
        continue;
      }
      const keepSpawned = resolveSessionChildOwners({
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
      // A deadline also moves a readable row into the complementary window.
      activityExpiresAt = Math.min(activityExpiresAt, work?.expiresAt ?? Infinity);
      if (work?.view !== opts.subagentView) {
        continue;
      }
    }
    if (
      entry.snoozedUntil !== undefined &&
      entry.snoozedUntil > now &&
      params.personalPins?.has(key)
    ) {
      activityExpiresAt = Math.min(activityExpiresAt, entry.snoozedUntil - 1);
    }
    if (
      opts.pinned !== undefined &&
      (params.personalPinRank
        ? params.personalPinRank(pair) > 0
        : entry.pinnedAt !== undefined && isPinnableSessionEntry(storeKey, entry)) !== opts.pinned
    ) {
      continue;
    }
    if (matchesSearch && !matchesSearch(key, entry, target)) {
      continue;
    }
    if (activeMinutes !== undefined) {
      const activity =
        opts.sortBy === "activity" ? sessionActivityTimestamp(entry) : (entry.updatedAt ?? 0);
      const expiresAt = activity + activeMinutes * 60_000;
      if (expiresAt < now) {
        if (canStopAtExpiredActivity) {
          break;
        }
        continue;
      }
      // Facets include candidates absent from the selected person or returned page.
      activityExpiresAt = Math.min(activityExpiresAt, expiresAt);
    }
    const effectiveOwner = projectOwner(entry, identities, cfg, configuredAgentIds)?.actor;
    if (
      profileRelation?.relationship === "owned" &&
      (effectiveOwner?.identity?.type !== "profile" ||
        effectiveOwner.identity.id !== profileRelation.profileId)
    ) {
      continue;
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
    // Facets and selectors describe readable sessions, not private profile activity.
    if (effectiveOwner) {
      addSessionOwnerFacetIdentity(ownerFacet, effectiveOwner);
    }
    if (creatorId && resolveSessionCreatorActor(entry.createdActor)?.id !== creatorId) {
      continue;
    }
    if (ownerId && effectiveOwner?.id !== ownerId) {
      continue;
    }
    // Preserve the existing viewer-independent owner facet; explicit relations still narrow it.
    if (personalKeys && !personalKeys.has(key)) {
      continue;
    }
    if (opts.includePeople || opts.involvingProfileId) {
      const associated = projectPeople(entry, identities, effectiveOwner);
      peopleSessionCount += 1;
      peopleIncomplete ||=
        (entry.participantCount ?? entry.participants?.length ?? 0) >= MAX_SESSION_PARTICIPANTS ||
        entry.participants?.some((participant) => participant.identity.type === "legacy") === true;
      for (const person of associated) {
        const existing = people.get(person.identity.id);
        if (existing) {
          existing.identity = person.identity;
          existing.label = person.label;
          existing.avatarUrl = person.avatarUrl;
          existing.sessionCount += 1;
        } else {
          // Counts belong to this request, never the cached association.
          people.set(person.identity.id, { ...person, sessionCount: 1 });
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
    if (
      ownerSessionCounts &&
      entry.archivedAt === undefined &&
      effectiveOwner?.identity?.type === "profile"
    ) {
      const profileId = effectiveOwner.identity.id;
      const counts = ownerSessionCounts.get(profileId) ?? { profileId, open: 0, running: 0 };
      counts.open += 1;
      ownerSessionProfiles!.set(key, profileId);
      ownerSessionCounts.set(profileId, counts);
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
    if (
      effectiveOwner?.identity?.type === "profile" &&
      effectiveOwner.identity.id === ownerFirstActorId &&
      (!window || ownerEntries.length < window.ownerLimit)
    ) {
      ownerEntries.push(pair);
    }
    // Facets and totals cover the full roster; retain only the requested ordered page.
    if (
      !window ||
      (totalCount >= window.offset && (window.limit === undefined || entries.length < window.limit))
    ) {
      entries.push(pair);
    }
    totalCount++;
  }

  const { people: visiblePeople, overflow } = projectSessionPeopleFacet(people, selectedProfileId);
  if (activityPulse && pulsePeople) {
    activityPulse.people = pulsePeople.size;
  }
  return {
    entries,
    ownerEntries,
    totalCount,
    ownerFacet: sortSessionOwnerFacet(ownerFacet),
    ...(ownerSessionCounts
      ? {
          ownerSessionProfiles,
          ownerSessionCounts: [...ownerSessionCounts.values()].toSorted((a, b) =>
            a.profileId.localeCompare(b.profileId),
          ),
        }
      : {}),
    // Empty time/search windows do not invalidate a resolved person link.
    involvingProfileId: selectedProfileId,
    ...(Number.isFinite(activityExpiresAt) ? { activityExpiresAt } : {}),
    ...(activityPulse ? { activityPulse } : {}),
    ...(opts.includePeople
      ? {
          people: visiblePeople,
          peopleIncomplete: peopleIncomplete || overflow,
          peopleSessionCount,
        }
      : {}),
  };
}

/** Open membership is metadata; running state is read from the current runtime owners. */
export function projectSessionOwnerRunningCounts(
  selection: SessionEntrySelection,
  projection: Pick<SessionRowProjection, "selectEntries" | "readLinkedWorkParents">,
  presentation: {
    rowContext: SessionListRowContext;
    executionCandidates(): ReadonlySet<string> | undefined;
    active(row: EntryRow): ReturnType<SessionListActiveRunProjector> | undefined;
    canReadLinkedEntry?: Parameters<SessionRowProjection["readLinkedWorkParents"]>[1];
  },
  getTarget: (key: string) => Parameters<typeof physicalRowIdentity>[0] | undefined,
  now: number,
  activeOnly?: boolean,
): SessionEntrySelection {
  const profiles = selection.ownerSessionProfiles;
  if (!selection.ownerSessionCounts || !profiles?.size) {
    return selection;
  }
  const { rowContext, canReadLinkedEntry } = presentation;
  const registered = rowContext.subagentRuns.activeChildSessionKeys();
  const candidates = presentation.executionCandidates();
  if (!registered.size && !candidates?.size) {
    return selection;
  }
  const identities = registered.size
    ? new Set([...registered, ...(candidates ?? [])])
    : candidates!;
  const rows = projection.selectEntries(
    { candidateSessionIdsOrKeys: identities, sortBy: null },
    true,
  );
  const counted = new Set<string>();
  const running = new Map<string, number>();
  let expiresAt = selection.activityExpiresAt ?? Infinity;
  const include = (row: EntryRow, deadline: number) => {
    const key =
      activeOnly && (row.key === "global" || row.key === "unknown")
        ? JSON.stringify([row.key, row.agentId])
        : row.key;
    const profile = profiles.get(key);
    if (!profile) {
      return;
    }
    const selected = getTarget(key);
    if (!selected || physicalRowIdentity(selected) !== physicalRowIdentity(row)) {
      return;
    }
    expiresAt = Math.min(expiresAt, deadline);
    if (!counted.has(key)) {
      counted.add(key);
      running.set(profile, (running.get(profile) ?? 0) + 1);
    }
  };
  for (const row of rows) {
    const direct =
      candidates?.has(row.key) || candidates?.has(row.entry.sessionId)
        ? presentation.active(row)
        : undefined;
    if (direct?.active && direct.status === "queued") {
      continue;
    }
    const executing = direct?.active === true;
    if (executing) {
      include(row, Infinity);
    }
    const spawnedExecution =
      executing &&
      (isSubagentSessionKey(row.key) ||
        Boolean(row.entry.spawnedBy) ||
        rowContext.subagentRuns.latestRunsByChildSessionKey.has(row.key));
    if (!row.parents.size || (!spawnedExecution && !registered.has(row.key))) {
      continue;
    }
    const deadline = spawnedExecution
      ? Infinity
      : rowContext.subagentRuns.nextChangeAt(row.key, true);
    const seen = new Set([row]);
    for (const child of seen) {
      for (const parent of projection.readLinkedWorkParents(child, canReadLinkedEntry)) {
        if (
          seen.has(parent) ||
          (child === row &&
            !spawnedExecution &&
            !rowContext.subagentRuns.retainsChildRun(parent.key, row.key))
        ) {
          continue;
        }
        const contribution = projectSessionChildContribution(
          child,
          parent.key,
          now,
          rowContext,
          true,
          true,
        );
        if (contribution.included && contribution.active) {
          include(parent, deadline);
          seen.add(parent);
        }
      }
    }
  }
  return {
    ...selection,
    ownerSessionCounts: selection.ownerSessionCounts.map((count) => ({
      ...count,
      running: running.get(count.profileId) ?? 0,
    })),
    ...(Number.isFinite(expiresAt) ? { activityExpiresAt: expiresAt } : {}),
  };
}

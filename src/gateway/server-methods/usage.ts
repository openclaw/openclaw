import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  validateSessionsUsageParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { readUsageOverviewBatch } from "../../infra/session-cost-usage-overview-batch.js";
import type { UsageOverviewSqlPageOrder } from "../../infra/session-cost-usage-overview-sql.worker.js";
import { createEmptyCostUsageTotals } from "../../infra/session-cost-usage-totals.js";
import { resolveUsageCostWorkerDayBucket } from "../../infra/session-cost-usage-worker-runtime.js";
import {
  loadSessionLogs,
  loadUsageLatencyFromCache,
  loadSessionUsageTimeSeries,
  type UsageCacheStatus,
} from "../../infra/session-cost-usage.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../../routing/session-key.js";
import { readSessionRowChangeRevision } from "../../sessions/session-row-changes.js";
import { readSessionTranscriptUpdateVersion } from "../../sessions/transcript-events.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { createUsageAggregateAccumulator } from "../../shared/usage-aggregates.js";
import {
  buildSummedUsageOverview,
  buildUsageOverview,
  selectUsageOverviewPage,
  usageOverviewRowKey,
  usageSearchCandidates,
  type UsageSearchCheck,
} from "../../shared/usage-overview.js";
import { extractQueryTerms } from "../../shared/usage-query.js";
import type {
  ActivityUsageResult,
  SessionUsageEntry,
  SessionUsageCreator,
  SessionsUsageAggregates,
  SessionsUsageResult,
  UsageOverviewOptions,
  UsageOverviewSlice,
} from "../../shared/usage-types.js";
import { readResidentUserProfileAliases } from "../../state/user-profile-list.js";
import {
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import type { projectSessionActor } from "../session-identity-projection.js";
import { readSessionMemberProfile } from "../session-member-profile.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "../session-row-projection-access.js";
import {
  prepareSessionMutationFacts,
  SessionMutationFactsUnavailableError,
} from "../session-sharing-preparation.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
  resolveSessionListBoundary,
} from "../session-sharing-read.js";
import { createSessionListEntryFilter } from "../session-sharing.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { loadUsageStatusStaleWhileRevalidate } from "./models-auth-status-usage-cache.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { accountUsageHandler } from "./usage-account.js";
import { formatDateLabel, resolveDayBucket } from "./usage-date-range.js";
import {
  createUsageOverviewReporter,
  prepareUsageOverviewUsage,
  withVisibleUsageOverviewRows,
} from "./usage-overview-report.js";
import {
  loadUsageOverviewSqlAgents,
  selectUsageOverviewSqlSessions,
  summarizeUsageOverviewSql,
} from "./usage-overview-sql.js";
import {
  resolveSessionUsageFileOrRespond,
  resolveUsageDateRangeOrRespond,
  usageCostHandler,
} from "./usage-request.js";
import {
  captureUsageSnapshotRevision,
  loadSessionsUsageSnapshotCached,
  usageComparisonRevision,
} from "./usage-result-cache.js";
import { withUsageRowAttribution } from "./usage-row-attribution.js";
import {
  loadUsageOverviewSummaries,
  loadUsageSessionSummaries,
  runUsageAgentTasks,
  withUsageRequestBudget,
  verifyUsageCreatorModel,
  verifyUsageFilterNames,
  verifyUsageSearch,
} from "./usage-session-loading.js";
import {
  loadUsageSessionContext,
  projectUsageCreator,
  selectUsageSessions,
  UsageSessionInvalidRequestError,
  type UsageGroupingMode,
  type UsageSessionSelection,
} from "./usage-session-selection.js";
import { assertValidParams } from "./validation.js";

export type { SessionUsageEntry, SessionsUsageAggregates, SessionsUsageResult };

let latencyReads: {
  config?: object;
  revision: string;
  reads: Map<string, ReturnType<typeof loadUsageLatencyFromCache>>;
} = { revision: "", reads: new Map() };

export const usageHandlers: GatewayRequestHandlers = {
  "usage.account": accountUsageHandler,
  "usage.status": async ({ respond, context, client, params }) => {
    const config = context.getRuntimeConfig();
    let agentId: string | undefined;
    if (params.agentId !== undefined) {
      if (typeof params.agentId !== "string") {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "Expected an agent ID.");
        return;
      }
      const selected = resolveConfiguredAgentIdOrRespondError(
        params.agentId,
        config,
        respond,
        client,
      );
      if (!selected) {
        return;
      }
      agentId = selected;
    }
    const coldRead = hasGatewayClientCap(
      client?.connect?.caps,
      GATEWAY_CLIENT_CAPS.USAGE_REFRESHING,
    )
      ? ("refresh-marker" as const)
      : undefined;
    const summary = await loadUsageStatusStaleWhileRevalidate({
      config,
      agentId,
      coldRead,
    });
    respond(true, summary, undefined);
  },
  "usage.cost": usageCostHandler,
  "sessions.usage": withUsageRequestBudget(async ({ respond, params, context, client }, budget) => {
    if (!assertValidParams(params, validateSessionsUsageParams, "sessions.usage", respond)) {
      return;
    }

    if (params.creatorModel !== undefined && params.projection !== "overview") {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "creatorModel requires the overview projection",
      );
      return;
    }
    const activity = params.projection === "activity";
    const creatorKey = normalizeOptionalString(params.creatorKey);
    if (activity && !creatorKey) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "Activity requires a creatorKey");
      return;
    }
    const p: typeof params = activity
      ? {
          projection: "overview" as const,
          creatorKey,
          agentId: params.agentId,
          agentScope: params.agentScope,
          startDate: params.startDate,
          endDate: params.endDate,
          range: params.range,
          mode: params.mode,
          timeZone: params.timeZone,
          utcOffset: params.utcOffset,
          groupBy: params.groupBy,
        }
      : params;
    if (activity) {
      const unsupported = Object.keys(params).find((key) => !Object.hasOwn(p, key));
      if (unsupported) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `Activity does not support ${unsupported}`,
        );
        return;
      }
    }
    const dateRange = resolveUsageDateRangeOrRespond(p, respond);
    if (!dateRange) {
      return;
    }
    const { interpretation: dateInterpretation, range } = dateRange;
    const config = context.getRuntimeConfig();
    const sessionCap = operatorSessionCap(client ?? null, config);
    const visibilityFilter: Parameters<typeof selectUsageSessions>[0]["visibilityFilter"] =
      sessionCap !== undefined
        ? (key, entry, target) =>
            createSessionListEntryFilter({
              client: client ?? null,
              cfg: context.getRuntimeConfig(),
              membership:
                target && !isIncognitoSessionKey(key)
                  ? getSessionRowProjection(context)?.readMembership({
                      agentId: target.agentId,
                      key: target.storeKey ?? key,
                      storePath: target.storeTarget.storePath,
                    })
                  : undefined,
            })?.(key, entry) !== false
        : undefined;
    const boundary =
      sessionCap === undefined
        ? undefined
        : resolveSessionListBoundary({ client: client ?? null, cfg: config }, { sessionCap });
    const sqlViewer =
      sessionCap === undefined || boundary === undefined
        ? undefined
        : boundary === "none"
          ? { sessionCap: "none" as const }
          : { profileId: boundary.profileId, sessionCap };
    const profileId = gatewayClientSessionCreator(client ?? null)?.id;
    const visibilityIdentity = sessionCap && profileId ? `${profileId}:${sessionCap}` : undefined;
    const { startMs, endMs, includeUntimestamped } = range;
    const dayBucket = resolveDayBucket(dateInterpretation, range.civilDays);
    const limit = activity ? 0 : p.projection === "overview" ? 50 : (p.limit ?? 50);
    const hasOverviewOptions =
      p.projection === "overview" ||
      p.query !== undefined ||
      p.selectedDays !== undefined ||
      p.selectedHours !== undefined ||
      p.selectedSessions !== undefined ||
      p.recentKeys !== undefined ||
      p.sort !== undefined ||
      p.sortDirection !== undefined ||
      p.offset !== undefined;
    const overviewOptions: UsageOverviewOptions | undefined = hasOverviewOptions
      ? {
          limit,
          offset: p.offset,
          query: p.query,
          selectedDays: p.selectedDays,
          selectedHours: p.selectedHours,
          creatorModel: p.creatorModel,
          selectedSessions: p.selectedSessions,
          recentKeys: p.recentKeys,
          sort: p.sort,
          sortDirection: p.sortDirection,
        }
      : undefined;
    const includeContextWeight = p.includeContextWeight ?? false;
    const includeAllContext = extractQueryTerms(overviewOptions?.query ?? "").some(
      (term) => term.key?.toLowerCase() === "has" && term.value.toLowerCase() === "context",
    );
    const specificKey = normalizeOptionalString(p.key) ?? null;
    const requestedAgentId = normalizeOptionalString(p.agentId);
    const requestedAllAgents = p.agentScope === "all";
    if (requestedAllAgents && (requestedAgentId || specificKey)) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "agentScope=all cannot be combined with key or agentId",
      );
      return;
    }
    const specificSessionOwner = specificKey
      ? resolveRequestedSessionAgentId(config, specificKey, requestedAgentId)
      : undefined;
    if (specificSessionOwner && !specificSessionOwner.ok) {
      respond(false, undefined, specificSessionOwner.error);
      return;
    }
    const implicitAgent =
      !requestedAllAgents && !specificSessionOwner?.agentId && !requestedAgentId
        ? resolveRequestedSessionAgentId(config, "main")
        : undefined;
    if (implicitAgent && !implicitAgent.ok) {
      respond(false, undefined, implicitAgent.error);
      return;
    }
    const effectiveAgentId = requestedAllAgents
      ? undefined
      : normalizeAgentId(
          specificSessionOwner?.agentId ?? requestedAgentId ?? implicitAgent?.agentId,
        );
    const groupingMode: UsageGroupingMode =
      p.groupBy === "family" || p.includeHistorical === true ? "family" : "instance";
    const sqlOverview: UsageOverviewSqlPageOrder | undefined =
      p.projection === "overview" &&
      !includeContextWeight &&
      !specificKey &&
      !p.query?.trim() &&
      !p.selectedHours?.length &&
      p.recentKeys === undefined
        ? {
            ...(activity ? { creatorsOnly: true } : {}),
            ...(p.creatorModel && !p.selectedSessions?.length
              ? { creatorModel: p.creatorModel }
              : {}),
            size: Math.max(0, p.offset ?? 0) + limit,
            ...(effectiveAgentId ? { hydrate: { offset: Math.max(0, p.offset ?? 0), limit } } : {}),
            sort: p.sort ?? "recent",
            ascending: p.sortDirection === "asc",
            selected: p.selectedSessions ?? [],
            ...(p.selectedDays?.length ? { days: p.selectedDays } : {}),
          }
        : undefined;

    let result: Awaited<ReturnType<typeof loadSessionsUsageSnapshotCached>>;
    try {
      result = await loadSessionsUsageSnapshotCached({
        configRef: config,
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : { agentScope: "all" }),
        startMs,
        endMs,
        includeUntimestamped,
        dayBucket,
        groupingMode,
        specificKey,
        includeContextWeight,
        creatorKey,
        projection: activity ? "activity" : p.projection === "overview" ? "overview" : "detail",
        includeAllContext,
        ...(sqlOverview
          ? {
              summedPage: JSON.stringify(sqlOverview),
              page: { offset: Math.max(0, p.offset ?? 0), limit },
            }
          : {}),
        ...(visibilityIdentity ? { visibilityIdentity } : {}),
        shareRead: sessionCap === undefined || visibilityIdentity !== undefined,
        load: async (
          sharedBudget,
          beginStoreRead,
          sourceRevision = captureUsageSnapshotRevision(
            config,
            visibilityIdentity,
            effectiveAgentId,
          ),
        ) => {
          const readBudget = sharedBudget ?? budget;
          const now = Date.now();
          const loadedSessionRevision = readSessionRowChangeRevision();
          const pickedCreator = creatorKey === undefined ? undefined : safeParseJson(creatorKey);
          const creatorKeys =
            Array.isArray(pickedCreator) &&
            pickedCreator[0] === "profile" &&
            typeof pickedCreator[1] === "string"
              ? [...readResidentUserProfileAliases(pickedCreator[1])].map((id) =>
                  JSON.stringify(["profile", id]),
                )
              : creatorKey && [creatorKey];
          const summedAgents = sqlOverview
            ? await readBudget.read(
                async () =>
                  loadUsageOverviewSqlAgents({
                    beginStoreRead,
                    config,
                    agentId: effectiveAgentId,
                    startMs,
                    endMs,
                    dayBucket,
                    grouping: groupingMode,
                    page: sqlOverview,
                    ...(includeUntimestamped ? { includeUntimestamped } : {}),
                    ...(sqlViewer
                      ? {
                          viewer: {
                            creatorIds: sqlViewer.profileId
                              ? [
                                  sqlViewer.profileId,
                                  ...readResidentUserProfileAliases(sqlViewer.profileId),
                                ]
                              : [],
                            sessionCap: sqlViewer.sessionCap,
                          },
                        }
                      : {}),
                    ...(creatorKeys ? { creatorKeys } : {}),
                  }),
                () => undefined,
              )
            : undefined;
          const summed =
            summedAgents &&
            summarizeUsageOverviewSql({
              agents: summedAgents,
              config,
              page: { ...sqlOverview!, offset: Math.max(0, p.offset ?? 0), limit },
            });
          const pageRows = new Set(summed?.pageKeys);
          const selectedKeys = new Set(p.selectedSessions);
          const visibleEntries = summedAgents
            ? selectUsageOverviewSqlSessions({
                agents: summedAgents,
                grouping: groupingMode,
                keeps: (agentId, key) =>
                  selectedKeys.has(key) || pageRows.has(usageOverviewRowKey({ agentId, key })),
              })
            : await readBudget.read(
                () =>
                  selectUsageSessions({
                    config,
                    projection: requireSessionRowProjection(context),
                    agentId: effectiveAgentId,
                    specificKey,
                    groupingMode,
                    startMs,
                    endMs,
                    visibilityFilter,
                  }),
                () => [],
              );
          const profiles: Parameters<typeof projectSessionActor>[1] = new Map();
          const matchedEntries = visibleEntries.map((entry) => ({
            entry,
            creator: projectUsageCreator(entry, profiles, config),
          }));
          const mergedEntries = matchedEntries
            .filter(({ creator }) => !creatorKey || creator.key === creatorKey)
            .map(({ entry }) => entry);
          if (
            p.projection !== "overview" &&
            mergedEntries.reduce((count, entry) => count + entry.instances.length, 0) > 20_000
          ) {
            throw new UsageSessionInvalidRequestError(
              "Usage details include more than 20,000 session instances; narrow the date range or open a session.",
            );
          }

          if (includeAllContext) {
            await readBudget.read(
              () => loadUsageSessionContext(mergedEntries, visibilityFilter),
              () => undefined,
            );
          }
          const sessions: SessionUsageEntry[] = [];
          const summaryParams = {
            entries: mergedEntries,
            read: readBudget.read,
            config,
            startMs,
            endMs,
            includeUntimestamped,
            dayBucket,
          };
          const overviewSummaries =
            p.projection === "overview"
              ? await loadUsageOverviewSummaries(summaryParams)
              : undefined;
          const loadedSummaries =
            overviewSummaries ?? (await loadUsageSessionSummaries(summaryParams));
          const { summaries, computing } = loadedSummaries;
          if (summed && overviewSummaries) {
            for (const [index, entry] of mergedEntries.entries()) {
              const ref = overviewSummaries.usage.refs.get(usageOverviewRowKey(entry));
              const packed = ref && overviewSummaries.usage.packed[ref[0]];
              const usage =
                packed && readUsageOverviewBatch(packed.batch, packed.refreshing, [ref[1]])[0];
              if (usage) {
                usage.sessionId = entry.sessionId;
                summaries[index] = usage;
              }
            }
          }
          const cacheStatus: UsageCacheStatus | undefined = summed
            ? {
                status: summed.queued > 0 ? "refreshing" : "fresh",
                cachedFiles: summed.cachedFiles - summed.pending,
                pendingFiles: summed.queued,
                staleFiles: 0,
                ...(summed.refreshedAt > 0 ? { refreshedAt: summed.refreshedAt } : {}),
              }
            : loadedSummaries.cacheStatus;
          const unsummarized = summed
            ? { count: summed.pending, of: summed.cachedFiles }
            : overviewSummaries?.summarizing
              ? { count: overviewSummaries.summarizing, of: overviewSummaries.instances }
              : undefined;
          const summarizing: SessionsUsageResult["partial"] = unsummarized?.count
            ? {
                reason: "summarizing",
                message: `Usage is still being summarized for ${unsummarized.count} of ${unsummarized.of} sessions; totals are incomplete and update automatically.`,
              }
            : undefined;

          const usageByEntry = new Map(
            mergedEntries.map((entry, index) => [
              entry,
              { usage: summaries[index], computing: computing[index] },
            ]),
          );
          for (const { entry: merged, creator } of matchedEntries) {
            const loaded = usageByEntry.get(merged);
            const usage = loaded?.usage ?? null;
            const channel = sessionDeliveryChannel(merged.storeEntry);
            const origin = sessionDeliveryOrigin(merged.storeEntry);
            sessions.push({
              key: merged.key,
              label: merged.label,
              sessionId: merged.sessionId,
              scope: merged.scope ?? "instance",
              sessionFamilyKey: merged.sessionFamilyKey,
              currentSessionId: merged.currentSessionId,
              includedSessionIds: merged.includedSessionIds,
              historicalInstanceCount: merged.includedSessionIds?.length,
              updatedAt: merged.updatedAt,
              agentId: merged.agentId,
              creatorKey: creator.key,
              createdActor: creator.actor,
              channel,
              chatType: merged.storeEntry?.chatType ?? origin?.chatType,
              origin,
              modelOverride: merged.storeEntry?.modelOverride,
              providerOverride: merged.storeEntry?.providerOverride,
              modelProvider: merged.storeEntry?.modelProvider,
              model: merged.storeEntry?.model,
              usage,
              ...((!usage && !overviewSummaries) || loaded?.computing ? { computing: true } : {}),
              hasContextWeight: merged.hasContextWeight ?? Boolean(merged.contextWeight),
              contextWeight: includeContextWeight ? (merged.contextWeight ?? null) : undefined,
            });
          }

          if (overviewSummaries && !summarizing && !summed) {
            await readBudget.read(
              () =>
                prepareUsageOverviewUsage({
                  usage: overviewSummaries.usage,
                  rows: sessions.filter((row) => !creatorKey || row.creatorKey === creatorKey),
                  dayBucket: resolveUsageCostWorkerDayBucket(dayBucket),
                }),
              () => undefined,
            );
          }

          return {
            updatedAt: now,
            sourceRevision,
            sessions,
            cacheStatus: readBudget.exhausted()
              ? {
                  cachedFiles: 0,
                  pendingFiles: 0,
                  staleFiles: 0,
                  ...cacheStatus,
                  status: "partial" as const,
                }
              : cacheStatus,
            ...(readBudget.exhausted()
              ? { partial: { reason: "time-budget" as const, message: readBudget.hint } }
              : summarizing
                ? { partial: summarizing }
                : {}),
            ...(activity &&
            (!summedAgents || summedAgents.some((agent) => agent.report.creatorScoped))
              ? { scopedCreatorKey: creatorKey }
              : {}),
            sources: visibleEntries,
            ...(overviewSummaries && !summed ? { overviewUsage: overviewSummaries.usage } : {}),
            ...(summed ? { summed } : {}),
            sessionRevision: loadedSessionRevision,
            changeKeys: summedAgents
              ? new Set(
                  summedAgents.flatMap(({ report }) =>
                    report.rangeKeys.concat(Object.keys(report.entries)),
                  ),
                )
              : "any",
          };
        },
      });
    } catch (err) {
      if (err instanceof UsageSessionInvalidRequestError) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, err.message);
        return;
      }
      throw err;
    }
    const sourcesByAgent = new Map<string, Map<string, UsageSessionSelection>>();
    for (const source of result.sources) {
      const sources =
        sourcesByAgent.get(source.agentId) ?? new Map<string, UsageSessionSelection>();
      sources.set(source.key, source);
      sourcesByAgent.set(source.agentId, sources);
    }
    const contextReads = new Map<
      UsageSessionSelection,
      Awaited<ReturnType<typeof prepareSessionMutationFacts>> | undefined
    >();
    const hydratedSources = new Set<UsageSessionSelection>();
    const sourceFor = ({ agentId, key }: SessionUsageEntry) =>
      agentId === undefined ? undefined : sourcesByAgent.get(agentId)?.get(key);
    const committedEntry = (source: UsageSessionSelection) =>
      source.contextTarget && !source.storeEntry?.incognito
        ? getSessionRowProjection(context)?.readCapabilityEntry({
            agentId: source.agentId,
            storePath: source.contextTarget.storeTarget.storePath,
            key: source.key,
          })
        : undefined;
    const snapshotIsCurrent = () =>
      result.sessionRevision === readSessionRowChangeRevision() &&
      config === context.getRuntimeConfig();
    try {
      const profiles = await prepareSessionSharingProfiles(client ?? null);
      const prepareUnavailableSources = async () => {
        const signal = getAsyncWorkSignal();
        for (const session of result.sessions) {
          const source = sourceFor(session);
          if (
            !source ||
            !session.agentId ||
            contextReads.has(source) ||
            (!session.hasContextWeight && snapshotIsCurrent()) ||
            committedEntry(source) !== undefined
          ) {
            continue;
          }
          signal?.throwIfAborted();
          contextReads.set(source, undefined);
          try {
            const prepared = await prepareSessionMutationFacts({
              cfg: context.getRuntimeConfig(),
              sessionKey: session.key,
              agentId: session.agentId,
            });
            if (signal?.aborted) {
              prepared.release();
              signal.throwIfAborted();
            }
            contextReads.set(source, prepared);
          } catch (error) {
            if (!(error instanceof SessionMutationFactsUnavailableError)) {
              throw error;
            }
          }
        }
      };
      const readVisibleRows = () => {
        const currentConfig = context.getRuntimeConfig();
        const { entryFilter: currentFilter, sessionCap: currentSessionCap } =
          prepareProjectedSessionSharing({
            cfg: currentConfig,
            client: client ?? null,
            profiles,
            isMember: () => false,
          });
        return result.sessions.flatMap((session): SessionUsageEntry[] => {
          const source = sourceFor(session);
          const committed = source && committedEntry(source);
          let current = committed?.entry;
          let membership =
            source?.contextTarget && !isIncognitoSessionKey(source.key)
              ? getSessionRowProjection(context)?.readMembership({
                  agentId: source.agentId,
                  key: source.contextTarget.storedKey,
                  storePath: source.contextTarget.storeTarget.storePath,
                })
              : undefined;
          if (committed === undefined && source) {
            const prepared = contextReads.get(source);
            if (prepared) {
              try {
                const facts = prepared.readCurrent(currentConfig);
                current = facts.target?.entry;
                membership = facts.membership;
              } catch (error) {
                if (!(error instanceof SessionMutationFactsUnavailableError)) {
                  throw error;
                }
              }
            } else if (!contextReads.has(source) && snapshotIsCurrent()) {
              current = source.storeEntry;
            }
          }
          if (
            source?.storeEntry
              ? !current ||
                (currentFilter &&
                  !currentFilter(
                    session.key,
                    current,
                    readSessionMemberProfile(profileId, membership).present,
                  ))
              : currentSessionCap === "none" || currentSessionCap === "invited"
          ) {
            return [];
          }
          return session.hasContextWeight && current?.sessionId !== session.sessionId
            ? [
                {
                  ...session,
                  hasContextWeight: false,
                  contextWeight: includeContextWeight ? null : undefined,
                },
              ]
            : [session];
        });
      };
      const selectRows = (rows: SessionUsageEntry[]) =>
        rows.filter((row) => !creatorKey || row.creatorKey === creatorKey);
      const reportDayBucket = resolveUsageCostWorkerDayBucket(dayBucket);
      const searchInputs = {
        config,
        startMs,
        endMs,
        dayBucket: reportDayBucket,
        includeUntimestamped,
        read: budget.read,
        source: sourceFor,
      };
      let searchPartial: UsageCacheStatus["partial"];
      let filterChecks: UsageSearchCheck[] = [];
      const verifySearch = async (rows: SessionUsageEntry[], checks: UsageSearchCheck[]) => {
        filterChecks = checks.filter((check) => check.filterOnly);
        const required = checks.filter((check) => !check.filterOnly);
        if (overviewOptions && required.length) {
          searchPartial = await verifyUsageSearch({
            ...searchInputs,
            options: overviewOptions,
            rows,
            checks: required,
          });
        }
      };
      const reportFor = createUsageOverviewReporter({
        read: budget.read,
        verifySearch,
        usage: overviewOptions && result.overviewUsage,
        options: overviewOptions,
        dayBucket: reportDayBucket,
      });
      let visible: SessionUsageEntry[];
      let settledReport: UsageOverviewSlice | undefined;
      if (result.summed) {
        visible = result.sessions;
      } else {
        await budget.read(prepareUnavailableSources, () => undefined);
        visible = readVisibleRows();
        const selected = selectRows(visible);
        if (!reportFor && overviewOptions?.query) {
          await verifySearch(
            selected,
            usageSearchCandidates(selected, overviewOptions, reportDayBucket),
          );
        }
        settledReport = reportFor ? await reportFor.run(selected) : undefined;
        const page = settledReport
          ? settledReport.sessions
          : overviewOptions
            ? selectUsageOverviewPage({
                rows: selected,
                options: overviewOptions,
                dayBucket: reportDayBucket,
              })
            : selected.slice(0, limit);
        const pageSources = page.flatMap((row) => {
          const source = sourceFor(row);
          return source ? [source] : [];
        });
        if (
          pageSources.length > 0 &&
          (await budget.read(
            async () => {
              await loadUsageSessionContext(pageSources, visibilityFilter);
              return true;
            },
            () => false,
          ))
        ) {
          pageSources.forEach((source) => hydratedSources.add(source));
          settledReport = undefined;
          visible = visible.map((row) => {
            const source = sourceFor(row);
            return source && hydratedSources.has(source)
              ? {
                  ...row,
                  hasContextWeight: Boolean(source.contextWeight),
                  contextWeight: includeContextWeight ? (source.contextWeight ?? null) : undefined,
                }
              : row;
          });
        }
      }
      const selected = selectRows(visible);
      const accumulator = createUsageAggregateAccumulator();
      if (!overviewOptions) {
        selected.forEach((row) => accumulator.add(row));
      }
      let slice:
        | UsageOverviewSlice
        | Pick<UsageOverviewSlice, "sessions" | "totals" | "aggregates">;
      if (reportFor) {
        const report = settledReport ?? (await reportFor.run(selected));
        slice = withVisibleUsageOverviewRows(
          reportFor.covers(selected) ? report : reportFor.local(selected),
          visible,
        );
      } else if (activity && result.summed) {
        accumulator.merge({
          totals: createEmptyCostUsageTotals(),
          aggregates: {
            ...result.summed.attribution,
            byCreator: result.summed.attribution.byCreator?.filter(
              (creator) => creator.key === creatorKey,
            ),
          },
        });
        slice = { sessions: [], totals: accumulator.totals, aggregates: accumulator.finish() };
      } else if (result.summed && overviewOptions) {
        slice = buildSummedUsageOverview({
          ...result.summed,
          rows: selected,
          options: overviewOptions,
          dayBucket: reportDayBucket,
        });
      } else {
        slice = overviewOptions
          ? buildUsageOverview({
              rows: selected,
              modelRows: "recorded",
              options: overviewOptions,
              dayBucket: reportDayBucket,
              compact: p.projection === "overview",
            })
          : {
              sessions: selected.slice(0, limit),
              totals: accumulator.totals,
              aggregates: accumulator.finish(),
            };
      }
      let comparisonPartial: UsageCacheStatus["partial"];
      if ("overview" in slice && slice.overview.creatorModelUsage) {
        const checks = slice.creatorModelChecks ?? result.summed?.creatorModelChecks;
        if (checks?.length) {
          const verification = await verifyUsageCreatorModel({
            config,
            startMs,
            endMs,
            dayBucket,
            includeUntimestamped,
            read: budget.read,
            usage: slice.overview.creatorModelUsage,
            checks,
            selectedDays: p.selectedDays,
            source: (agentId, key) => sourcesByAgent.get(agentId)?.get(key),
          });
          comparisonPartial = verification.partial;
          const { creatorModelChecks: _checks, ...verified } = slice;
          slice = {
            ...verified,
            overview: { ...verified.overview, creatorModelUsage: verification.usage },
          };
        }
      }
      const selection = p.selectedSessions?.length ? new Set(p.selectedSessions) : undefined;
      const explicit =
        specificKey !== null || selection !== undefined || visibilityFilter !== undefined;
      const latencyAgents = new Map<
        string,
        { population?: string[]; rows: string[][]; positions: number[] }
      >();
      const latencyAgent = (agentId: string) => {
        let agent = latencyAgents.get(agentId);
        if (!agent) {
          agent = { rows: [], positions: [], ...(explicit ? { population: [] } : {}) };
          latencyAgents.set(agentId, agent);
        }
        return agent;
      };
      const sessionIdsOf = (source: UsageSessionSelection) =>
        source.instances.map((instance) => instance.sessionId);
      if (explicit) {
        for (const row of selection ? selected : visible) {
          const source = sourceFor(row);
          if (source && (!selection || selection.has(row.key))) {
            latencyAgent(source.agentId).population!.push(...sessionIdsOf(source));
          }
        }
      } else {
        sourcesByAgent.forEach((_, agentId) => latencyAgent(agentId));
      }
      slice.sessions.forEach((row, position) => {
        const source = sourceFor(row);
        if (source && row.usage?.latency) {
          const agent = latencyAgent(source.agentId);
          agent.rows.push(sessionIdsOf(source));
          agent.positions.push(position);
        }
      });
      const latencyRevision = `${readSessionTranscriptUpdateVersion()}:${readSessionRowChangeRevision()}`;
      if (
        latencyReads.config !== config ||
        latencyReads.revision !== latencyRevision ||
        latencyReads.reads.size >= 64
      ) {
        latencyReads = { config, revision: latencyRevision, reads: new Map() };
      }
      const { reads } = latencyReads;
      const latencies =
        p.projection === "overview"
          ? []
          : await budget.read(
              () =>
                runUsageAgentTasks(
                  [...latencyAgents].map(([agentId, agent]) => async () => {
                    const readKey = JSON.stringify([
                      agentId,
                      startMs,
                      endMs,
                      agent.population,
                      agent.rows,
                    ]);
                    let read = reads.get(readKey);
                    if (!read) {
                      read = loadUsageLatencyFromCache({
                        config,
                        agentId,
                        startMs,
                        endMs,
                        population: agent.population,
                        rows: agent.rows,
                      });
                      reads.set(readKey, read);
                      void read.catch(() => reads.delete(readKey));
                    }
                    return { agent, latency: await read };
                  }),
                ),
              () => [],
            );
      let rangeP95: number | undefined;
      const rowP95 = new Map<number, number>();
      for (const { agent, latency } of latencies) {
        if (latency?.range !== undefined) {
          rangeP95 = Math.max(rangeP95 ?? 0, latency.range);
        }
        latency?.rows.forEach((value, index) => {
          if (value !== undefined) {
            rowP95.set(agent.positions[index]!, value);
          }
        });
      }
      if (rangeP95 !== undefined && slice.aggregates.latency) {
        slice = {
          ...slice,
          aggregates: {
            ...slice.aggregates,
            latency: { ...slice.aggregates.latency, p95Ms: rangeP95 },
          },
        };
      }
      if (rowP95.size > 0) {
        slice = {
          ...slice,
          sessions: slice.sessions.map((row, position) => {
            const p95Ms = rowP95.get(position);
            return p95Ms === undefined || !row.usage?.latency
              ? row
              : { ...row, usage: { ...row.usage, latency: { ...row.usage.latency, p95Ms } } };
          }),
        };
      }
      const creatorOptions = new Map<string, SessionUsageCreator & { sessionCount: number }>();
      for (const row of result.summed ? [] : visible) {
        if (row.creatorKey) {
          const option = creatorOptions.get(row.creatorKey);
          creatorOptions.set(row.creatorKey, {
            key: row.creatorKey,
            actor: row.createdActor,
            sessionCount: (option?.sessionCount ?? 0) + 1,
          });
        }
      }
      for (const option of result.summed?.creatorOptions ?? []) {
        creatorOptions.set(option.key, option);
      }
      const partial = budget.exhausted()
        ? { reason: "time-budget" as const, message: budget.hint }
        : (searchPartial ?? comparisonPartial ?? result.partial ?? result.cacheStatus?.partial);
      if (partial && "overview" in slice) {
        slice.overview.queryWarnings.push(partial.message);
      }
      const attributionOptions = {
        preserveRecordedUsage: p.projection === "overview" && p.creatorModel === undefined,
      };
      if ("overview" in slice) {
        if (filterChecks.length) {
          await verifyUsageFilterNames({
            ...searchInputs,
            rows: selected,
            checks: filterChecks,
            overview: slice.overview,
          });
        }
        slice.overview.selectedRows = slice.overview.selectedRows.map((row) =>
          withUsageRowAttribution(row, attributionOptions),
        );
      }
      getAsyncWorkSignal()?.throwIfAborted();
      const comparisonRevision =
        p.projection === "overview" && !activity
          ? usageComparisonRevision(config, result, slice.totals.totalTokens, visibilityIdentity)
          : undefined;
      const report = {
        ...slice,
        sessions: slice.sessions.map((session) => {
          const row = withUsageRowAttribution(session, attributionOptions);
          const source = sourceFor(row);
          return result.summed || (source && hydratedSources.has(source))
            ? row
            : Object.assign({}, row, { hasContextWeight: false, contextWeight: undefined });
        }),
        updatedAt: result.updatedAt,
        ...(comparisonRevision ? { comparisonRevision } : {}),
        startDate: formatDateLabel(startMs, dateInterpretation),
        endDate: formatDateLabel(endMs, dateInterpretation),
        creatorOptions: [...creatorOptions.values()],
        cacheStatus: partial
          ? {
              cachedFiles: 0,
              pendingFiles: 0,
              staleFiles: 0,
              ...result.cacheStatus,
              status: "partial" as const,
            }
          : result.cacheStatus,
        ...(partial ? { partial } : {}),
      };
      respond(
        true,
        activity
          ? ({
              updatedAt: report.updatedAt,
              startDate: report.startDate,
              endDate: report.endDate,
              aggregates: {
                byCreator: report.aggregates.byCreator?.filter(
                  (creator) => creator.key === creatorKey,
                ),
              },
              cacheStatus: report.cacheStatus,
              partial: report.partial,
            } satisfies ActivityUsageResult)
          : report,
      );
    } finally {
      contextReads.forEach((read) => read?.release());
    }
  }),
  "sessions.usage.timeseries": async ({ respond, params, context }) => {
    const resolved = await resolveSessionUsageFileOrRespond(
      params,
      "timeseries",
      respond,
      context.getRuntimeConfig(),
    );
    if (!resolved) {
      return;
    }
    let filter: Parameters<typeof loadSessionUsageTimeSeries>[0]["filter"];
    if (params?.selectedDays !== undefined) {
      if (
        !assertValidParams(
          params,
          validateSessionsUsageParams,
          "sessions.usage.timeseries",
          respond,
        )
      ) {
        return;
      }
      const dates = resolveUsageDateRangeOrRespond(params, respond);
      if (!dates) {
        return;
      }
      filter = {
        startMs: dates.range.startMs,
        endMs: dates.range.endMs,
        days: params.selectedDays,
        dayBucket: resolveDayBucket(dates.interpretation),
      };
    }
    const timeseries = await loadSessionUsageTimeSeries({
      ...resolved,
      filter,
      maxPoints: 200,
    });

    if (!timeseries) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `No chat history found for session: ${resolved.key}`,
      );
      return;
    }

    respond(true, timeseries, undefined);
  },
  "sessions.usage.logs": async ({ respond, params, context }) => {
    const limit =
      typeof params?.limit === "number" && Number.isFinite(params.limit)
        ? Math.min(params.limit, 1000)
        : 200;

    const resolved = await resolveSessionUsageFileOrRespond(
      params,
      "logs",
      respond,
      context.getRuntimeConfig(),
    );
    if (!resolved) {
      return;
    }
    const logs = await loadSessionLogs({ ...resolved, limit });

    respond(true, { logs: logs ?? [] }, undefined);
  },
};

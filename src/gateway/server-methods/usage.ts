import { isDeepStrictEqual } from "node:util";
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
} from "../../shared/usage-overview.js";
import { extractQueryTerms } from "../../shared/usage-query.js";
import type {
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
import { readGatewayAccessRevision } from "../gateway-access-revision.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import { SessionAccessPreparationPendingError } from "../session-access-authority.js";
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
import { captureSessionStoreRouting } from "../session-utils-store-sources.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { loadUsageStatusStaleWhileRevalidate } from "./models-auth-status-usage-cache.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { formatDateLabel, resolveDayBucket } from "./usage-date-range.js";
import {
  createUsageOverviewReporter,
  prepareUsageOverviewUsage,
  usageOverviewRowKey,
  withVisibleUsageOverviewRows,
} from "./usage-overview-report.js";
import {
  loadUsageOverviewSqlAgents,
  summarizeUsageOverviewSql,
  usageOverviewSqlCreatorGroups,
} from "./usage-overview-sql.js";
import {
  resolveSessionUsageFileOrRespond,
  resolveUsageDateRangeOrRespond,
  usageCostHandler,
} from "./usage-request.js";
import { loadSessionsUsageSnapshotCached } from "./usage-result-cache.js";
import {
  loadUsageOverviewSummaries,
  loadUsageSessionSummaries,
  runUsageAgentTasks,
  withUsageRequestBudget,
  type UsageRequestBudget,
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

// p95 reads of the current transcripts; a transcript or session row write starts a new set.
let latencyReads: {
  config?: object;
  revision: string;
  reads: Map<string, ReturnType<typeof loadUsageLatencyFromCache>>;
} = { revision: "", reads: new Map() };

function withUsageAccessRetry(
  read: (
    request: GatewayRequestHandlerOptions,
    budget: UsageRequestBudget,
  ) => Promise<"settled" | "stale">,
) {
  return withUsageRequestBudget(async (request, budget) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if ((await read(request, budget)) !== "stale") {
        return;
      }
    }
    request.respond(false, undefined, new SessionAccessPreparationPendingError().error);
  });
}

export const usageHandlers: GatewayRequestHandlers = {
  "usage.status": async ({ respond, context, client }) => {
    // Only clients with bounded retry machinery may receive an incomplete cold result.
    // In-process dispatch reuses the originating request's client, capabilities
    // included, so a plugin proxying this method inside a capable UI request
    // would inherit the marker without any way to converge it. Such a caller
    // must pass a capless client, the way board bindings force `client: null`.
    const coldRead = hasGatewayClientCap(
      client?.connect?.caps,
      GATEWAY_CLIENT_CAPS.USAGE_REFRESHING,
    )
      ? ("refresh-marker" as const)
      : undefined;
    const summary = await loadUsageStatusStaleWhileRevalidate({
      config: context.getRuntimeConfig(),
      coldRead,
    });
    respond(true, summary, undefined);
  },
  "usage.cost": usageCostHandler,
  "sessions.usage": withUsageAccessRetry(async ({ respond, params, context, client }, budget) => {
    if (!assertValidParams(params, validateSessionsUsageParams, "sessions.usage", respond)) {
      return "settled";
    }

    const p = params;
    const dateRange = resolveUsageDateRangeOrRespond(p, respond);
    if (!dateRange) {
      return "settled";
    }
    const { interpretation: dateInterpretation, range } = dateRange;
    const config = context.getRuntimeConfig();
    const sessionCap = operatorSessionCap(client ?? null, config);
    const readDisclosureRevision = () => getSessionRowProjection(context)?.disclosureRevision;
    const disclosureRevision = readDisclosureRevision();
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
    // The summed overview applies the same boundary in SQL over the rows it reads.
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
    const limit = p.projection === "overview" ? 50 : (p.limit ?? 50);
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
    const creatorKey = normalizeOptionalString(p.creatorKey);
    const specificKey = normalizeOptionalString(p.key) ?? null;
    const requestedAgentId = normalizeOptionalString(p.agentId);
    const requestedAllAgents = p.agentScope === "all";
    if (requestedAllAgents && (requestedAgentId || specificKey)) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "agentScope=all cannot be combined with key or agentId",
      );
      return "settled";
    }
    const specificSessionOwner = specificKey
      ? resolveRequestedSessionAgentId(config, specificKey, requestedAgentId)
      : undefined;
    if (specificSessionOwner && !specificSessionOwner.ok) {
      respond(false, undefined, specificSessionOwner.error);
      return "settled";
    }
    const implicitAgent =
      !requestedAllAgents && !specificSessionOwner?.agentId && !requestedAgentId
        ? resolveRequestedSessionAgentId(config, "main")
        : undefined;
    if (implicitAgent && !implicitAgent.ok) {
      respond(false, undefined, implicitAgent.error);
      return "settled";
    }
    const effectiveAgentId = requestedAllAgents
      ? undefined
      : normalizeAgentId(
          specificSessionOwner?.agentId ?? requestedAgentId ?? implicitAgent?.agentId,
        );
    const groupingMode: UsageGroupingMode =
      p.groupBy === "family" || p.includeHistorical === true ? "family" : "instance";
    // The overview of everything the operator may see sums its population in SQL and reads
    // rows only for the table page, the selected sessions, and the sessions a date selection
    // matches; filters, hours, and the whole history (with its untimestamped usage) keep
    // per-session rows.
    const sqlOverview: UsageOverviewSqlPageOrder | undefined =
      p.projection === "overview" &&
      !includeUntimestamped &&
      !specificKey &&
      !p.query?.trim() &&
      !p.selectedHours?.length &&
      p.recentKeys === undefined
        ? {
            size: Math.max(0, p.offset ?? 0) + limit,
            sort: p.sort ?? "recent",
            ascending: p.sortDirection === "asc",
            selected: p.selectedSessions ?? [],
            ...(p.selectedDays?.length ? { days: p.selectedDays } : {}),
          }
        : undefined;

    const membershipScoped = sessionCap === "invited";
    let result: Awaited<ReturnType<typeof loadSessionsUsageSnapshotCached>>;
    try {
      result = await loadSessionsUsageSnapshotCached({
        configRef: config,
        visibilityRevision: disclosureRevision,
        membershipScoped,
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : { agentScope: "all" }),
        startMs,
        endMs,
        includeUntimestamped,
        dayBucket,
        groupingMode,
        specificKey,
        includeContextWeight,
        creatorKey,
        projection: p.projection === "overview" ? "overview" : "detail",
        includeAllContext,
        ...(sqlOverview ? { summedPage: JSON.stringify(sqlOverview) } : {}),
        ...(visibilityIdentity ? { visibilityIdentity } : {}),
        load: async () => {
          const now = Date.now();
          const loadedAccessRevision = readGatewayAccessRevision();
          const loadedSessionRevision = readSessionRowChangeRevision();
          // An unfiltered overview sums its population in SQL and reads only the page's rows.
          const loadSummed = (creators?: ReadonlyMap<string, string[]>) =>
            budget.read(
              async () =>
                loadUsageOverviewSqlAgents({
                  config,
                  agentId: effectiveAgentId,
                  startMs,
                  endMs,
                  dayBucket,
                  grouping: groupingMode,
                  page: sqlOverview!,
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
                  ...(creators ? { creators } : {}),
                }),
              () => undefined,
            );
          const summedPage = { ...sqlOverview!, offset: Math.max(0, p.offset ?? 0), limit };
          // A creator selection sums the stored creator groups that project to its key; the
          // creator options still come from every creator.
          const everyCreator = sqlOverview ? await loadSummed() : undefined;
          const summedAgents =
            everyCreator && creatorKey
              ? await loadSummed(usageOverviewSqlCreatorGroups(everyCreator, creatorKey, config))
              : everyCreator;
          const summed = summedAgents && {
            ...summarizeUsageOverviewSql({ agents: summedAgents, config, page: summedPage }),
            ...(creatorKey && everyCreator
              ? {
                  creatorOptions: summarizeUsageOverviewSql({
                    agents: everyCreator,
                    config,
                    page: summedPage,
                  }).creatorOptions,
                }
              : {}),
          };
          // Rows load for the table page and the selected sessions only.
          const rowKeys = new Set([...(summed?.pageKeys ?? []), ...(p.selectedSessions ?? [])]);
          const pageAgents = summedAgents?.map((agent) => ({
            agentId: agent.agentId,
            page: agent.report.page.filter((row) => rowKeys.has(row.sessionKey)),
            historyElsewhere: agent.report.pageHistoryElsewhere.filter((row) =>
              rowKeys.has(row.sessionKey),
            ),
          }));
          const visibleEntries = await budget.read(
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
                ...(pageAgents
                  ? {
                      page: {
                        sessions: pageAgents.flatMap((agent) =>
                          agent.page.map((row) => ({
                            agentId: agent.agentId,
                            sessionId: row.sessionId,
                            mtime: row.mtimeMs,
                            key: row.sessionKey,
                            ...(row.sessionFile ? { sessionFile: row.sessionFile } : {}),
                          })),
                        ),
                        keys: new Set(
                          pageAgents.flatMap((agent) =>
                            agent.page.flatMap((row) =>
                              row.historyOwnerKey
                                ? [row.sessionKey, row.historyOwnerKey]
                                : [row.sessionKey],
                            ),
                          ),
                        ),
                        historyElsewhere: new Set(
                          pageAgents.flatMap((agent) =>
                            agent.historyElsewhere.map(
                              (row) => `${row.sessionKey}\0${row.sessionId}`,
                            ),
                          ),
                        ),
                      },
                    }
                  : {}),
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
          // Overview reports stay inside the request deadline and read budget, returning a
          // marked partial result when a large range exceeds them. Detail reports decode every
          // instance's full rollup, so they keep a size limit.
          if (
            p.projection !== "overview" &&
            mergedEntries.reduce((count, entry) => count + entry.instances.length, 0) > 20_000
          ) {
            throw new UsageSessionInvalidRequestError(
              "Usage details include more than 20,000 session instances; narrow the date range or open a session.",
            );
          }

          // Context queries need the saved report for every candidate; ordinary reads hydrate the page.
          if (includeAllContext) {
            await budget.read(
              () => loadUsageSessionContext(mergedEntries, visibilityFilter),
              () => undefined,
            );
          }
          const sessions: SessionUsageEntry[] = [];
          const summaryParams = {
            entries: mergedEntries,
            read: budget.read,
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
            // Page rows carry their own usage; the summed report needs no packed rows.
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
          // Sessions without rows and broken chains refresh in the background; stored rows count.
          const cacheStatus: UsageCacheStatus | undefined = summed
            ? {
                status: summed.queued > 0 ? "refreshing" : "fresh",
                cachedFiles: summed.cachedFiles - summed.pending,
                pendingFiles: summed.queued,
                staleFiles: 0,
                ...(summed.refreshedAt > 0 ? { refreshedAt: summed.refreshedAt } : {}),
              }
            : loadedSummaries.cacheStatus;
          // Unsummarized instances (refresh or upgrade backfill) make every total a lower bound.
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
              // Overview loads mark rows without packed usage as computing themselves.
              ...((!usage && !overviewSummaries) || loaded?.computing ? { computing: true } : {}),
              hasContextWeight: Boolean(merged.contextWeight),
              contextWeight: includeContextWeight ? (merged.contextWeight ?? null) : undefined,
            });
          }

          // Prepare reusable cohorts only once the overview is fully summarized.
          if (overviewSummaries && !summarizing && !summed) {
            await budget.read(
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
            sessions,
            cacheStatus: budget.exhausted()
              ? {
                  cachedFiles: 0,
                  pendingFiles: 0,
                  staleFiles: 0,
                  ...cacheStatus,
                  status: "partial" as const,
                }
              : cacheStatus,
            ...(budget.exhausted()
              ? { partial: { reason: "time-budget" as const, message: budget.hint } }
              : summarizing
                ? { partial: summarizing }
                : {}),
            sources: visibleEntries,
            ...(overviewSummaries && !summed ? { overviewUsage: overviewSummaries.usage } : {}),
            ...(summed ? { summed } : {}),
            accessRevision: loadedAccessRevision,
            sessionRevision: loadedSessionRevision,
            visibilityRevision: disclosureRevision,
          };
        },
      });
    } catch (err) {
      if (err instanceof UsageSessionInvalidRequestError) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, err.message);
        return "settled";
      }
      throw err;
    }
    const snapshotUsesVisibility = result.summed !== undefined || membershipScoped;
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
      result.accessRevision === readGatewayAccessRevision() &&
      disclosureRevision === readDisclosureRevision() &&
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
      let rowsAccessRevision = result.accessRevision;
      let rowsDisclosureRevision = disclosureRevision;
      const readVisibleRows = () => {
        const currentConfig = context.getRuntimeConfig();
        rowsAccessRevision = readGatewayAccessRevision();
        rowsDisclosureRevision = readDisclosureRevision();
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
          // Cached reports are data; current receipt metadata owns publication authority.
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
      // Overview projections aggregate packed usage off the Gateway thread.
      const reportFor = createUsageOverviewReporter({
        usage: overviewOptions && result.overviewUsage,
        options: overviewOptions,
        dayBucket: reportDayBucket,
      });
      // Refill once after an access change. Continued churn may shorten the page, never extend the scan.
      let visible: SessionUsageEntry[] | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await budget.read(prepareUnavailableSources, () => undefined);
        visible = readVisibleRows();
        const selected = selectRows(visible);
        const page = reportFor
          ? (await reportFor.run(selected)).sessions
          : overviewOptions
            ? selectUsageOverviewPage({
                rows: selected,
                options: overviewOptions,
                dayBucket: reportDayBucket,
              })
            : selected.slice(0, limit);
        const pageSources = page.flatMap((row) => {
          const source = sourceFor(row);
          return source && !hydratedSources.has(source) ? [source] : [];
        });
        if (pageSources.length === 0) {
          break;
        }
        visible = undefined;
        const hydrated = await budget.read(
          async () => {
            await loadUsageSessionContext(pageSources, visibilityFilter);
            return true;
          },
          () => false,
        );
        if (hydrated) {
          pageSources.forEach((source) => hydratedSources.add(source));
        } else {
          break;
        }
        result = {
          ...result,
          sessions: result.sessions.map((row) => {
            const source = sourceFor(row);
            return source && hydratedSources.has(source)
              ? {
                  ...row,
                  hasContextWeight: Boolean(source.contextWeight),
                  contextWeight: includeContextWeight ? (source.contextWeight ?? null) : undefined,
                }
              : row;
          }),
        };
      }
      if (!visible) {
        await budget.read(prepareUnavailableSources, () => undefined);
        visible = readVisibleRows();
      }
      let selected = selectRows(visible);
      const accumulator = createUsageAggregateAccumulator();
      if (!overviewOptions) {
        selected.forEach((row) => accumulator.add(row));
      }
      let slice:
        | UsageOverviewSlice
        | Pick<UsageOverviewSlice, "sessions" | "totals" | "aggregates">;
      if (reportFor) {
        const report = await reportFor.run(selected);
        // Access can change while the worker aggregates. Publish only what the current
        // authority permits: re-read visibility with no await before the response.
        visible = readVisibleRows();
        selected = selectRows(visible);
        slice = withVisibleUsageOverviewRows(
          reportFor.covers(selected) ? report : reportFor.local(selected),
          visible,
        );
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
      // Detail p95 comes from the transcript at read time: the range from its most recently
      // active sessions' timed turns, each row from all of its own. A session selection narrows
      // the range to the selected sessions, and a restricted viewer's range to its visible
      // sessions; other filters do not. A range or row without any timed transcript turn (all
      // cold-stored or deleted) keeps the largest stored quarter p95 the fold carries. The
      // overview reads only the usage tables and keeps that stored p95.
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
        : (result.partial ?? result.cacheStatus?.partial);
      if (partial && "overview" in slice) {
        slice.overview.queryWarnings.push(partial.message);
      }
      getAsyncWorkSignal()?.throwIfAborted();
      const currentConfig = context.getRuntimeConfig();
      const currentAccessRevision = readGatewayAccessRevision();
      if (
        (snapshotUsesVisibility ? result.accessRevision : rowsAccessRevision) !==
          currentAccessRevision ||
        (snapshotUsesVisibility ? result.visibilityRevision : rowsDisclosureRevision) !==
          readDisclosureRevision() ||
        ((config !== currentConfig || result.accessRevision !== currentAccessRevision) &&
          sessionCap !== operatorSessionCap(client ?? null, currentConfig)) ||
        (config !== currentConfig &&
          !isDeepStrictEqual(
            captureSessionStoreRouting(config),
            captureSessionStoreRouting(currentConfig),
          ))
      ) {
        return "stale";
      }
      respond(true, {
        ...slice,
        sessions: slice.sessions.map((row) => {
          const source = sourceFor(row);
          return source && hydratedSources.has(source)
            ? row
            : Object.assign({}, row, { hasContextWeight: false, contextWeight: undefined });
        }),
        updatedAt: result.updatedAt,
        startDate: formatDateLabel(startMs, dateInterpretation),
        endDate: formatDateLabel(endMs, dateInterpretation),
        creatorOptions: [...creatorOptions.values()],
        cacheStatus: partial
          ? {
              cachedFiles: 0,
              pendingFiles: 0,
              staleFiles: 0,
              ...result.cacheStatus,
              status: "partial",
            }
          : result.cacheStatus,
        ...(partial ? { partial } : {}),
      });
    } finally {
      contextReads.forEach((read) => read?.release());
    }
    return "settled";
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

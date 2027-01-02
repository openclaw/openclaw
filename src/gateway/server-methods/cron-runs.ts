import { validateCronRunsParams } from "../../../packages/gateway-protocol/src/index.js";
import {
  isInvalidCronRunJobIdError,
  projectCronRunHistoryPage,
  selectCronRunHistoryPage,
  type ReadCronRunHistoryPageOptions,
} from "../../cron/run-history.js";
import { cronStoreKey } from "../../cron/store/key.js";
import {
  readCronRunHistoryCandidates,
  readCronRunHistoryRecords,
} from "../../cron/store/read-only.js";
import type { CronRunHistoryPageQuery } from "../../cron/store/read-only.types.js";
import { normalizeAgentIdStrict } from "../../routing/session-key.js";
import {
  type CronCallerScope,
  cronJobMatchesCallerScope,
  readCronCallerScope,
} from "./cron-caller-scope.js";
import {
  assertCronReadCurrent,
  resolveCronJobId,
  respondCronJobNotFound,
  respondInvalidCronParams,
  respondMissingCronJobId,
} from "./cron-job-access.js";
import { cronRunLogPageFilters, filterCronRunLogJobsByAgent } from "./cron-run-log-filters.js";
import { createCronSessionVisibility, cronJobIsVisible } from "./cron-visibility.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { assertValidParams } from "./validation.js";

export async function cronRunsHandler(
  options: GatewayRequestHandlerOptions,
  personalRunScope?: CronCallerScope,
) {
  const { params, respond, context, client } = options;
  if (!assertValidParams(params, validateCronRunsParams, "cron.runs", respond)) {
    return;
  }
  const p = params;
  if (p.agentId !== undefined && !normalizeAgentIdStrict(p.agentId).ok) {
    respondInvalidCronParams(
      respond,
      "cron.runs",
      "Invalid agentId. Use an agent ID from agents.list.",
    );
    return;
  }
  const hasJobSelector = p.id !== undefined || p.jobId !== undefined;
  const jobId = resolveCronJobId(p);
  const scope = p.scope ?? (hasJobSelector ? "job" : "all");
  const visibilityRead = createCronSessionVisibility(client, context);
  const assertCurrent = (storeKey: string) => {
    assertCronReadCurrent(options);
    if ((context.cron.getStoreKey?.() ?? cronStoreKey(context.cronStorePath)) !== storeKey) {
      throw new Error("Cron history store changed; retry the request");
    }
  };
  if (scope === "all" && readCronCallerScope(client)) {
    respondInvalidCronParams(respond, "cron.runs", "scope all is not allowed by caller scope");
    return;
  }
  if (scope !== "all" && !jobId) {
    respondMissingCronJobId(respond, "cron.runs");
    return;
  }
  try {
    const loadedJobs =
      scope === "all"
        ? await context.cron.list({ includeDisabled: true })
        : [await context.cron.readJob(jobId!)].filter((job) => job !== undefined);
    const storeKey = context.cron.getStoreKey?.() ?? cronStoreKey(context.cronStorePath);
    const initialCallerScope = personalRunScope ?? readCronCallerScope(client);
    if (!jobId || initialCallerScope?.currentJobId !== jobId) {
      await visibilityRead.prepare();
    }
    const resolvePageOptions = (
      callerScope = personalRunScope ?? readCronCallerScope(client),
    ): ReadCronRunHistoryPageOptions | undefined => {
      const visibility =
        jobId && callerScope?.currentJobId === jobId ? undefined : visibilityRead.resolve();
      const defaultAgentId = context.cron.getDefaultAgentId();
      if (scope === "all") {
        if (callerScope) {
          throw new Error("Cron history scope changed; retry the request");
        }
        const jobs = filterCronRunLogJobsByAgent(
          loadedJobs.flatMap(({ id }) => {
            const job = context.cron.getJob(id);
            return job ? [job] : [];
          }),
          p.agentId,
          defaultAgentId,
        ).filter((job) => cronJobIsVisible(job, visibility, defaultAgentId));
        const visibleIds = new Set(jobs.map((job) => job.id));
        return {
          storeKey,
          ...cronRunLogPageFilters(p),
          agentId: p.agentId,
          jobNameById: Object.fromEntries(jobs.map((job) => [job.id, job.name])),
          entryFilter: visibility
            ? (entry) =>
                visibleIds.has(entry.jobId) &&
                (!entry.sessionKey || visibility(entry.sessionKey, p.agentId, entry))
            : undefined,
        };
      }
      const job = context.cron.getJob(jobId!);
      const matchedJob =
        job &&
        filterCronRunLogJobsByAgent([job], p.agentId, defaultAgentId).length > 0 &&
        cronJobMatchesCallerScope({
          job,
          callerScope,
          defaultAgentId,
          allowCurrentJob: true,
          allowPersonalRun: true,
        }) &&
        cronJobIsVisible(job, visibility, defaultAgentId)
          ? job
          : undefined;
      if ((callerScope || p.agentId || visibility) && !matchedJob) {
        respondCronJobNotFound(respond, jobId!);
        return undefined;
      }
      return {
        storeKey,
        jobId,
        ...cronRunLogPageFilters(p),
        jobNameById:
          matchedJob && typeof matchedJob.name === "string"
            ? { [jobId!]: matchedJob.name }
            : undefined,
        entryFilter: visibility
          ? (entry) => !entry.sessionKey || visibility(entry.sessionKey, matchedJob?.agentId, entry)
          : undefined,
      };
    };
    const initialOptions = resolvePageOptions(initialCallerScope);
    if (!initialOptions) {
      return;
    }
    const pageQuery: CronRunHistoryPageQuery | undefined = initialOptions.entryFilter
      ? undefined
      : {
          view: p.view === "summary" ? "summary" : "full",
          limit: initialOptions.limit,
          offset: initialOptions.offset,
          agentId: initialOptions.agentId,
          runId: initialOptions.runId,
          status: initialOptions.status,
          statuses: initialOptions.statuses,
          deliveryStatus: initialOptions.deliveryStatus,
          deliveryStatuses: initialOptions.deliveryStatuses,
          sortDir: initialOptions.sortDir,
        };
    let candidates = await readCronRunHistoryCandidates(
      storeKey,
      scope === "all" ? undefined : jobId,
      p.query,
      p.query || pageQuery ? initialOptions.jobNameById : undefined,
      pageQuery,
    );
    if (candidates.hydratedPage) {
      const hydrated = candidates.hydratedPage;
      if (scope !== "all" && !context.cron.getJob(jobId!) && !hydrated.hasAnyJobRow) {
        assertCurrent(storeKey);
        respondCronJobNotFound(respond, jobId!);
        return;
      }
      assertCurrent(storeKey);
      const pageOptions = resolvePageOptions();
      if (!pageOptions) {
        return;
      }
      if (!pageOptions.entryFilter) {
        const entries = hydrated.entries;
        for (const entry of entries) {
          const jobName =
            pageOptions.jobNameById && Object.hasOwn(pageOptions.jobNameById, entry.jobId)
              ? pageOptions.jobNameById[entry.jobId]
              : undefined;
          if (jobName) {
            entry.jobName = jobName;
          } else {
            delete entry.jobName;
          }
        }
        respond(
          true,
          {
            entries,
            total: hydrated.total,
            offset: hydrated.offset,
            limit: hydrated.limit,
            hasMore: hydrated.hasMore,
            nextOffset: hydrated.nextOffset,
          },
          undefined,
        );
        return;
      }
      candidates = await readCronRunHistoryCandidates(
        storeKey,
        scope === "all" ? undefined : jobId,
        p.query,
        p.query ? pageOptions.jobNameById : undefined,
      );
    }
    const { records } = candidates;
    if (
      scope !== "all" &&
      !context.cron.getJob(jobId!) &&
      projectCronRunHistoryPage(records, { storeKey, jobId, limit: 1 }).total === 0
    ) {
      assertCurrent(storeKey);
      respondCronJobNotFound(respond, jobId!);
      return;
    }
    const queryMatchedTaskIds = candidates.queryMatches
      ? new Set(candidates.queryMatches)
      : undefined;
    const initial = selectCronRunHistoryPage(records, { ...initialOptions, queryMatchedTaskIds });
    const details = await readCronRunHistoryRecords(
      storeKey,
      initial.records.map((row) => row.id),
      p.view,
    );
    assertCurrent(storeKey);
    const pageOptions = resolvePageOptions();
    if (!pageOptions) {
      return;
    }
    const hydratedById = new Map(details.map((record) => [record.id, record]));
    const selection = selectCronRunHistoryPage(
      records.map((record) => hydratedById.get(record.id) ?? record),
      { ...pageOptions, queryMatchedTaskIds },
    );
    const selectedIds = new Set(selection.records.map((row) => row.id));
    const entries = projectCronRunHistoryPage(
      details.filter((row) => selectedIds.has(row.id)),
      {
        ...pageOptions,
        offset: 0,
        query: undefined,
        runId: undefined,
      },
    ).entries;
    respond(true, { ...selection.page, entries }, undefined);
  } catch (error) {
    if (!isInvalidCronRunJobIdError(error)) {
      throw error;
    }
    respondInvalidCronParams(respond, "cron.runs", "invalid id");
  }
}

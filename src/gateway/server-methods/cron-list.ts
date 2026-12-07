import { validateCronListParams } from "../../../packages/gateway-protocol/src/index.js";
import { resolveCronDeliveryPreviews } from "../../cron/delivery-preview.js";
import { resolveCronJobSessionBindings } from "../../cron/job-session-bindings.js";
import type { CronListPageResult } from "../../cron/service/list-page-types.js";
import type { CronJob } from "../../cron/types.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import {
  cronJobMatchesCallerScope,
  cronPersonalJobMatches,
  readCronCallerScope,
} from "./cron-caller-scope.js";
import {
  cronTransferRecipient,
  isCronOwnerOnlyReader,
  isHumanCronJobOwner,
} from "./cron-human-owner.js";
import { assertCronReadCurrent, respondInvalidCronParams } from "./cron-job-access.js";
import { startCronListDiagnostics } from "./cron-list-diagnostics.js";
import { projectCronListJobs } from "./cron-list-projection.js";
import { createCronSessionVisibility, cronJobIsVisible } from "./cron-visibility.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import { assertValidParams } from "./validation.js";

export const cronListHandler = createPreparedReadHandler((options) => {
  const { params, respond: originalRespond, context, client } = options;
  const diagnostics = startCronListDiagnostics(context.logGateway, originalRespond);
  const respondToCaller = diagnostics?.respond ?? originalRespond;
  const visibilityRead = createCronSessionVisibility(client, context);
  let handlerOutcome: "returned" | "threw" = "returned";
  let prepared = false;
  try {
    if (!assertValidParams(params, validateCronListParams, "cron.list", respondToCaller)) {
      return undefined;
    }
    const p = params;
    const admittedScope = readCronCallerScope(client);
    const callerScope = admittedScope?.manageAll ? undefined : admittedScope;
    const ownerOnlyRead = isCronOwnerOnlyReader(client);
    const requestedAgentId = p.agentId ? normalizeAgentId(p.agentId) : undefined;
    if (callerScope && requestedAgentId && requestedAgentId !== callerScope.agentId) {
      respondInvalidCronParams(respondToCaller, "cron.list", "agentId outside caller scope");
      return undefined;
    }
    const release = (outcome: "returned" | "threw") => {
      diagnostics?.finish(outcome);
    };
    const shareable = !ownerOnlyRead && !callerScope && !visibilityRead.resolve();
    diagnostics?.setRequestMode({
      compact: p.compact === true,
      previewsRequested: p.compact !== true && p.includeDeliveryPreviews !== false,
      scopeApplied: !shareable,
    });
    prepared = true;
    return {
      shareable,
      respond: respondToCaller,
      assertCurrent: () => assertCronReadCurrent(options),
      release,
      run: async (respond) => {
        const listOptions = {
          includeDisabled: p.includeDisabled,
          limit: p.limit,
          offset: p.offset,
          query: p.query,
          enabled: p.enabled,
          scheduleKind: p.scheduleKind,
          lastRunStatus: p.lastRunStatus,
          trigger: p.trigger,
          sortBy: p.sortBy,
          sortDir: p.sortDir,
          // Owners retain visibility when execution is retargeted to another agent.
          agentId: callerScope ? undefined : p.agentId,
        };
        const matchesRequestScope = (job: CronJob) => {
          const scope = readCronCallerScope(client);
          const currentScope = scope?.manageAll ? undefined : scope;
          const currentDefault = context.cron.getDefaultAgentId();
          if (
            !cronPersonalJobMatches(job, currentScope) &&
            !cronJobMatchesCallerScope({
              job,
              callerScope: currentScope,
              defaultAgentId: currentDefault,
              allowCurrentJob: true,
            })
          ) {
            return false;
          }
          if (!p.sessionKey) {
            return true;
          }
          const bindingAgentId = resolveCronJobSessionBindings(job, {
            cfg: context.getRuntimeConfig(),
            defaultAgentId: currentDefault,
          }).get(p.sessionKey);
          return (
            bindingAgentId !== undefined &&
            (parseAgentSessionKey(p.sessionKey) !== null ||
              !p.sessionAgentId ||
              bindingAgentId === normalizeAgentId(p.sessionAgentId))
          );
        };
        await visibilityRead.prepare();
        const cronVisibility = visibilityRead.resolve();
        diagnostics?.mark("listing");
        const selectedJobIds = new Set<string>();
        const matchesCurrentJob = (job: CronJob) =>
          (!ownerOnlyRead || isHumanCronJobOwner(client, job)) &&
          matchesRequestScope(job) &&
          (cronPersonalJobMatches(job, callerScope) ||
            isHumanCronJobOwner(client, job) ||
            Boolean(cronTransferRecipient(client, job)) ||
            cronJobIsVisible(job, visibilityRead.resolve(), context.cron.getDefaultAgentId()));
        const assertPageCurrent = () => {
          assertCronReadCurrent(options);
          const currentScope = readCronCallerScope(client);
          // The filtered total belongs to this scope, even when its visible page is empty.
          if (
            Boolean(currentScope && !currentScope.manageAll) !== Boolean(callerScope) ||
            Boolean(visibilityRead.resolve()) !== Boolean(cronVisibility)
          ) {
            throw new Error("Cron list visibility changed; refresh the page");
          }
          if (selectedJobIds.size <= 1) {
            for (const id of selectedJobIds) {
              const current = context.cron.getJob(id);
              if (!current || !matchesCurrentJob(current)) {
                throw new Error("Cron list visibility changed; refresh the page");
              }
            }
            return;
          }
          // This is the final publication check; consume this request's matched IDs.
          for (const current of context.cron.getLoadedJobs() ?? []) {
            if (!selectedJobIds.delete(current.id)) {
              continue;
            }
            if (!matchesCurrentJob(current)) {
              throw new Error("Cron list visibility changed; refresh the page");
            }
            if (selectedJobIds.size === 0) {
              return;
            }
          }
          throw new Error("Cron list visibility changed; refresh the page");
        };
        let matchesJob: ((job: CronJob) => boolean) | undefined;
        if (ownerOnlyRead || callerScope || cronVisibility || p.sessionKey) {
          diagnostics?.startScopeAttempt();
          matchesJob = (job) => {
            const matched = matchesCurrentJob(job);
            if (matched) {
              selectedJobIds.add(job.id);
            }
            return matched;
          };
        }
        let page: CronListPageResult;
        const finishPage = diagnostics?.startSourcePage();
        try {
          page = await context.cron.listPage(listOptions, matchesJob);
        } finally {
          finishPage?.();
        }
        diagnostics?.setReturnedCount(page.jobs.length);
        diagnostics?.mark("projection");
        const jobs = projectCronListJobs(context.cron, page, p.compact === true);
        if (p.compact === true || p.includeDeliveryPreviews === false) {
          // Full job rows are the default because editors need their payloads. Delivery
          // previews are independently suppressible so list-only callers avoid per-job I/O
          // without weakening the shipped full-response default.
          assertPageCurrent();
          respond(true, { ...page, jobs }, undefined);
          return;
        }
        diagnostics?.mark("previews");
        const deliveryPreviews = await resolveCronDeliveryPreviews({
          cfg: context.getRuntimeConfig(),
          defaultAgentId: context.cron.getDefaultAgentId(),
          jobs: page.jobs,
        });
        assertPageCurrent();
        respond(true, { ...page, jobs, deliveryPreviews }, undefined);
      },
    };
  } catch (error) {
    handlerOutcome = "threw";
    throw error;
  } finally {
    if (!prepared) {
      diagnostics?.finish(handlerOutcome);
    }
  }
});

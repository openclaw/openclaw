import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  type CronJob as CronJobWire,
  validateCronListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { resolveCronDeliveryPreviews } from "../../cron/delivery-preview.js";
import {
  matchesAutomationCreator,
  resolveCronJobSessionBindings,
} from "../../cron/job-session-bindings.js";
import { retiredJobRetentionMs } from "../../cron/retired-jobs.js";
import type { CronListPageResult } from "../../cron/service/list-page-types.js";
import type { CronJob, CronStoredJob } from "../../cron/types.js";
import { normalizeAgentIdStrict } from "../../routing/session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { SerializedJsonPayload } from "../serialized-json.js";
import {
  cronJobMatchesCallerScope,
  cronPersonalJobMatches,
  readCronCallerScope,
} from "./cron-caller-scope.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import { captureHumanCronAccess, cronViewerAccess } from "./cron-human-owner.js";
import { assertCronReadCurrent, respondInvalidCronParams } from "./cron-job-access.js";
import { startCronListDiagnostics } from "./cron-list-diagnostics.js";
import { projectCronListPage } from "./cron-list-projection.js";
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
    const requestedAgentId =
      p.agentId === undefined ? undefined : normalizeAgentIdStrict(p.agentId);
    if (requestedAgentId && !requestedAgentId.ok) {
      respondInvalidCronParams(
        respondToCaller,
        "cron.list",
        "Invalid agentId. Use an agent ID from agents.list.",
      );
      return undefined;
    }
    const sessionAgentId =
      p.sessionKey && p.sessionAgentId && !parseAgentSessionKey(p.sessionKey)
        ? normalizeAgentIdStrict(p.sessionAgentId)
        : undefined;
    if (sessionAgentId && !sessionAgentId.ok) {
      respondInvalidCronParams(
        respondToCaller,
        "cron.list",
        "Invalid sessionAgentId. Use an agent ID from agents.list.",
      );
      return undefined;
    }
    if (callerScope && requestedAgentId && requestedAgentId.value !== callerScope.agentId) {
      respondInvalidCronParams(respondToCaller, "cron.list", "agentId outside caller scope");
      return undefined;
    }
    const release = (outcome: "returned" | "threw") => {
      diagnostics?.finish(outcome);
    };
    const shareable = !p.sessionId && !callerScope && !visibilityRead.resolve();
    diagnostics?.setRequestMode({
      compact: p.compact === true,
      previewsRequested: p.compact !== true && p.includeDeliveryPreviews !== false,
      scopeApplied: !shareable,
    });
    prepared = true;
    return {
      shareable,
      respond(...response) {
        const [ok, payload] = response;
        if (!ok || p.compact || !isDirectGatewayUserClient(client)) {
          return respondToCaller(...response);
        }
        const page = asOptionalRecord(
          payload instanceof SerializedJsonPayload ? payload.toJSON() : payload,
        );
        if (!Array.isArray(page?.jobs)) {
          return respondToCaller(...response);
        }
        const visible = new Map<string, Record<string, unknown>>();
        const jobs = page.jobs.map((row: unknown) => {
          const view = asOptionalRecord(row);
          if (typeof view?.id !== "string") {
            return row;
          }
          const result = { ...view };
          visible.set(view.id, result);
          return result;
        });
        const human = captureHumanCronAccess(client);
        for (const job of context.cron.getLoadedJobs() ?? []) {
          const view = visible.get(job.id);
          if (view) {
            Object.assign(view, cronViewerAccess(human, view, job));
            visible.delete(job.id);
          }
          if (!visible.size) {
            break;
          }
        }
        for (const view of visible.values()) {
          Object.assign(view, cronViewerAccess(human, view));
        }
        response[1] = { ...page, jobs };
        respondToCaller(...response);
      },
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
          agentId: callerScope ? undefined : requestedAgentId?.value,
        };
        const matchesAccess = (job: CronJob) => {
          const scope = readCronCallerScope(client);
          const currentScope = scope?.manageAll ? undefined : scope;
          const currentDefault = context.cron.getDefaultAgentId();
          const personal = cronPersonalJobMatches(job, currentScope);
          if (
            !personal &&
            !cronJobMatchesCallerScope({
              job,
              callerScope: currentScope,
              defaultAgentId: currentDefault,
              allowCurrentJob: true,
            })
          ) {
            return false;
          }
          if (p.sessionKey) {
            const bindingAgentId = resolveCronJobSessionBindings(job, {
              cfg: context.getRuntimeConfig(),
              defaultAgentId: currentDefault,
            }).get(p.sessionKey);
            if (
              bindingAgentId === undefined ||
              (sessionAgentId && bindingAgentId !== sessionAgentId.value)
            ) {
              return false;
            }
          }
          if (personal) {
            return true;
          }
          const human = captureHumanCronAccess(client);
          return (
            human.owns(job) ||
            Boolean(human.transferRecipient(job)) ||
            cronJobIsVisible(job, visibilityRead.resolve(), currentDefault)
          );
        };
        await visibilityRead.prepare({
          sessionDetails: Boolean(p.sessionId && p.sessionKey),
        });
        const matchesCreator = (job: CronStoredJob) => {
          if (
            !p.sessionKey ||
            !p.sessionId ||
            job.sourceConversation?.sessionKey !== p.sessionKey
          ) {
            return false;
          }
          const entry = visibilityRead.sessionEntry(p.sessionKey, p.sessionAgentId);
          return (
            entry !== undefined &&
            isSameSessionOccurrence(
              {
                sessionId: p.sessionId,
                lifecycleRevision: job.sourceConversation.lifecycleRevision,
              },
              entry,
            ) &&
            matchesAutomationCreator(job.sourceConversation, p.sessionKey, entry)
          );
        };
        const cronVisibility = visibilityRead.resolve();
        diagnostics?.mark("listing");
        const scoped = callerScope || cronVisibility || p.sessionKey;
        const matchesCurrentJob = (job: CronStoredJob) =>
          (!scoped || matchesAccess(job)) &&
          (!p.archiveEffects ||
            (p.sessionKey !== undefined &&
              (job.enabled ||
                (job.lifetime === "temporary" &&
                  job.state.retiredAtMs === undefined &&
                  matchesCreator(job)))));
        const matchesJob = scoped || p.archiveEffects ? matchesCurrentJob : undefined;
        if (matchesJob) {
          diagnostics?.startScopeAttempt();
        }
        let page: CronListPageResult;
        const finishPage = diagnostics?.startSourcePage();
        try {
          page = await context.cron.listPage(listOptions, matchesJob);
        } finally {
          finishPage?.();
        }
        const selectedJobIds = page.selectedJobIds ?? new Set<string>();
        const assertPageCurrent = () => {
          assertCronReadCurrent(options);
          const currentScope = readCronCallerScope(client);
          if (
            (matchesJob && selectedJobIds.size !== page.total) ||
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
        diagnostics?.setReturnedCount(page.jobs.length);
        diagnostics?.mark("projection");
        const projection = projectCronListPage(context.cron, page, p.compact === true);
        const retentionMs = p.sessionId
          ? retiredJobRetentionMs(context.getRuntimeConfig().cron?.retiredJobRetention)
          : undefined;
        const projected =
          p.sessionKey && p.sessionId
            ? {
                ...projection,
                jobs: projection.jobs.map((job, index) => {
                  const stored: CronStoredJob | undefined = page.jobs[index];
                  const source = stored?.sourceConversation;
                  const sessionRelation: CronJobWire["sessionRelation"] =
                    stored?.id !== job.id
                      ? "unresolved"
                      : source?.sessionKey === p.sessionKey
                        ? matchesCreator(stored)
                          ? "source"
                          : "unresolved"
                        : "target";
                  if (
                    sessionRelation === "source" &&
                    stored?.lifetime === "temporary" &&
                    stored.state.retiredAtMs === undefined &&
                    retentionMs
                  ) {
                    return { ...job, sessionRelation, retirementRetentionMs: retentionMs };
                  }
                  return { ...job, sessionRelation };
                }),
              }
            : projection;
        if (p.compact === true || p.includeDeliveryPreviews === false) {
          assertPageCurrent();
          respond(true, projected, undefined);
          return;
        }
        diagnostics?.mark("previews");
        const deliveryPreviews = await resolveCronDeliveryPreviews({
          cfg: context.getRuntimeConfig(),
          defaultAgentId: context.cron.getDefaultAgentId(),
          jobs: page.jobs,
        });
        assertPageCurrent();
        respond(true, { ...projected, deliveryPreviews }, undefined);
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

import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { validateCronListParams } from "../../../packages/gateway-protocol/src/index.js";
import { resolveCronDeliveryPreviews } from "../../cron/delivery-preview.js";
import { resolveCronJobSessionBindings } from "../../cron/job-session-bindings.js";
import type { CronListPageResult } from "../../cron/service/list-page-types.js";
import type { CronJob } from "../../cron/types.js";
import { normalizeAgentIdStrict } from "../../routing/session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { SerializedJsonPayload } from "../serialized-json.js";
import {
  cronJobMatchesCallerScope,
  cronPersonalJobMatches,
  readCronCallerScope,
} from "./cron-caller-scope.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import {
  captureHumanCronAccess,
  cronViewerAccess,
  prepareCronAccountViewer,
  type CronAccountViewer,
} from "./cron-human-owner.js";
import { assertCronReadCurrent, respondInvalidCronParams } from "./cron-job-access.js";
import { startCronListDiagnostics } from "./cron-list-diagnostics.js";
import { projectCronListJobs } from "./cron-list-projection.js";
import { createCronSessionVisibility, cronJobIsVisible } from "./cron-visibility.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import { assertValidParams } from "./validation.js";

function prepareCronViewerPage(payload: unknown) {
  const page = asOptionalRecord(
    payload instanceof SerializedJsonPayload ? payload.toJSON() : payload,
  );
  if (!Array.isArray(page?.jobs)) {
    return undefined;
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
  return { page, jobs, visible };
}

export const cronListHandler = createPreparedReadHandler(async (options) => {
  const { params, respond: originalRespond, context, client } = options;
  const diagnostics = startCronListDiagnostics(context.logGateway, originalRespond);
  const respondToCaller = diagnostics?.respond ?? originalRespond;
  const visibilityRead = createCronSessionVisibility(client, context);
  let handlerOutcome: "returned" | "threw" = "returned";
  let prepared = false;
  let accountViewer: CronAccountViewer;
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
      accountViewer?.release();
      diagnostics?.finish(outcome);
    };
    accountViewer = p.compact ? undefined : await prepareCronAccountViewer(options);
    const visibilityApplied = Boolean(visibilityRead.resolve());
    const scopeApplied = Boolean(callerScope) || visibilityApplied;
    const assertScopeCurrent = () => {
      assertCronReadCurrent(options);
      const currentScope = readCronCallerScope(client);
      if (
        Boolean(currentScope && !currentScope.manageAll) !== Boolean(callerScope) ||
        Boolean(visibilityRead.resolve()) !== visibilityApplied
      ) {
        throw new Error("Cron list visibility changed; refresh the page");
      }
    };
    let assertCurrent = assertScopeCurrent;
    let viewerPage: ReturnType<typeof prepareCronViewerPage>;
    diagnostics?.setRequestMode({
      compact: p.compact === true,
      previewsRequested: p.compact !== true && p.includeDeliveryPreviews !== false,
      scopeApplied,
    });
    prepared = true;
    return {
      shareable: !scopeApplied,
      prepareResponse: accountViewer?.prepare
        ? async (payload) => {
            viewerPage = prepareCronViewerPage(payload);
            if (!viewerPage?.visible.size) {
              return;
            }
            const jobs = [];
            for (const job of context.cron.getLoadedJobs() ?? []) {
              if (viewerPage.visible.has(job.id)) {
                jobs.push(job);
              }
              if (jobs.length === viewerPage.visible.size) {
                break;
              }
            }
            await accountViewer?.prepare?.(jobs);
          }
        : undefined,
      respond(...response) {
        const [ok, payload] = response;
        if (!ok || p.compact || !isDirectGatewayUserClient(client)) {
          return respondToCaller(...response);
        }
        const projected = viewerPage ?? prepareCronViewerPage(payload);
        if (!projected) {
          return respondToCaller(...response);
        }
        const { page, jobs, visible } = projected;
        const human = captureHumanCronAccess(client);
        for (const job of context.cron.getLoadedJobs() ?? []) {
          const view = visible.get(job.id);
          if (view) {
            Object.assign(view, cronViewerAccess(human, view, job, accountViewer));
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
      assertCurrent: () => assertCurrent(),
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
        const matchesCurrentJob = (job: CronJob) => {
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
        await visibilityRead.prepare();
        const cronVisibility = visibilityRead.resolve();
        diagnostics?.mark("listing");
        const selectedJobIds = new Set<string>();
        assertCurrent = () => {
          assertScopeCurrent();
          if (selectedJobIds.size <= 1) {
            for (const id of selectedJobIds) {
              const current = context.cron.getJob(id);
              if (!current || !matchesCurrentJob(current)) {
                throw new Error("Cron list visibility changed; refresh the page");
              }
            }
            return;
          }
          let found = 0;
          for (const current of context.cron.getLoadedJobs() ?? []) {
            if (!selectedJobIds.has(current.id)) {
              continue;
            }
            if (!matchesCurrentJob(current)) {
              throw new Error("Cron list visibility changed; refresh the page");
            }
            if (++found === selectedJobIds.size) {
              return;
            }
          }
          throw new Error("Cron list visibility changed; refresh the page");
        };
        let matchesJob: ((job: CronJob) => boolean) | undefined;
        if (callerScope || cronVisibility || p.sessionKey) {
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
          respond(true, { ...page, jobs }, undefined);
          return;
        }
        diagnostics?.mark("previews");
        const deliveryPreviews = await resolveCronDeliveryPreviews({
          cfg: context.getRuntimeConfig(),
          defaultAgentId: context.cron.getDefaultAgentId(),
          jobs: page.jobs,
        });
        respond(true, { ...page, jobs, deliveryPreviews }, undefined);
      },
    };
  } catch (error) {
    handlerOutcome = "threw";
    throw error;
  } finally {
    if (!prepared) {
      accountViewer?.release();
      diagnostics?.finish(handlerOutcome);
    }
  }
});

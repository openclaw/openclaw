import {
  ErrorCodes,
  errorShape,
  validateCronRunParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { isInvalidCronSessionTargetIdError } from "../../cron/session-target.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isRecord } from "../../utils.js";
import { getCronManagementAuthority } from "../cron-creator-authority-grant.js";
import { CronPermissionRefusal } from "../operator-refusal.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import {
  assertCallerAutomationFailureAlertAllowed,
  assertCronModelJobAllowed,
  resolveCronMutationCommitGuard,
} from "./cron-caller-scope.js";
import { isCronInvalidRequestError } from "./cron-error-classification.js";
import { assertHumanCronExecutionAccess } from "./cron-human-owner.js";
import { cronRunQueuesBehindCaller } from "./cron-input-validation.js";
import {
  assertCronReadCurrent,
  respondInvalidCronParams,
  scopedCronJobHandler,
} from "./cron-job-access.js";
import { cronRunsHandler } from "./cron-runs.js";

export const cronRunHandler = scopedCronJobHandler(
  "cron.run",
  validateCronRunParams,
  async (options, { human, jobId, callerScope, job }) => {
    const { params: p, respond, context, client } = options;
    if (
      p.expectedProcessInstanceId &&
      p.expectedProcessInstanceId !== getGatewayProcessInstanceId()
    ) {
      respondInvalidCronParams(respond, "cron.run", "Gateway process changed after preflight");
      return;
    }
    let result: Awaited<ReturnType<typeof context.cron.enqueueRun>>;
    const cfg = context.getRuntimeConfig();
    try {
      assertHumanCronExecutionAccess(human, job);
      assertCronModelJobAllowed(client, cfg, job);
      assertCallerAutomationFailureAlertAllowed(job, callerScope);
      const commitGuard = resolveCronMutationCommitGuard(
        options,
        { human, callerScope, jobId, allowPersonalRun: true },
        {
          modelJobPolicy: { config: cfg, jobId },
          ...(callerScope?.personalReminder
            ? {
                assertCurrent: () => {
                  const current = context.cron.getJob(jobId);
                  if (!current) {
                    throw new TypeError("Automation no longer exists.");
                  }
                  assertCallerAutomationFailureAlertAllowed(current, callerScope);
                },
              }
            : {}),
        },
      );
      result = await context.cron.enqueueRun(jobId, p.mode ?? "force", { commitGuard });
    } catch (error) {
      if (error instanceof CronPermissionRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.FORBIDDEN, error.message));
        return;
      }
      if (error instanceof TypeError) {
        respondInvalidCronParams(respond, "cron.run", formatErrorMessage(error));
        return;
      }
      if (isInvalidCronSessionTargetIdError(error)) {
        respond(true, { ok: true, ran: false, reason: "invalid-spec" }, undefined);
        return;
      }
      if (isCronInvalidRequestError(error)) {
        respondInvalidCronParams(respond, "cron.run", formatErrorMessage(error));
        return;
      }
      throw error;
    }
    const ack = { ...result, processInstanceId: getGatewayProcessInstanceId() };
    const runQueuesBehindCaller =
      p.waitTimeoutMs !== undefined &&
      "enqueued" in result &&
      (await cronRunQueuesBehindCaller({
        job,
        cfg: context.getRuntimeConfig(),
        caller: client?.internal?.agentRuntimeIdentity,
        resolveDefaultAgentId: () => context.cron.getDefaultAgentId(),
      }));
    let run: unknown;
    let finished = false;
    if (p.waitTimeoutMs !== undefined && "enqueued" in result && !runQueuesBehindCaller) {
      finished = await context.cron.waitForManualRun(result.runId, p.waitTimeoutMs, options.signal);
    }
    if (finished && "enqueued" in result) {
      try {
        await cronRunsHandler(
          {
            ...options,
            params: { id: jobId, runId: result.runId, limit: 1 },
            respond: (ok, page) => {
              run =
                ok && isRecord(page) && Array.isArray(page.entries) ? page.entries[0] : undefined;
            },
          },
          callerScope?.personalProfileId ? callerScope : undefined,
        );
        assertCronReadCurrent(options);
        const identity = client?.internal?.agentRuntimeIdentity;
        if (identity) {
          getCronManagementAuthority(identity)?.();
        }
      } catch {
        run = undefined;
        finished = false;
      }
    }
    respond(true, run ? { ...ack, run } : finished ? { ...ack, finished } : ack, undefined);
  },
);

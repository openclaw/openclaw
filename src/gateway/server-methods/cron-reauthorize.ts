import { z } from "zod";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import {
  requiresCronRecreation,
  suspendedCronProfile,
} from "../../cron/service/openclaw-id-impact.js";
import type {
  CronReauthorization,
  CronReauthorizationResult,
} from "../../cron/store/job-mutations.types.js";
import type { CronStoredJob } from "../../cron/types.js";
import { isOpenClawIdTunnelPrincipalCurrent } from "../openclaw-id/tunnel-principal.js";
import { assertCronModelJobAllowed } from "./cron-caller-scope.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import {
  assertHumanCronExecutionAccess,
  assertHumanCronTargetAccess,
  canHumanManageCronJob,
  isDirectCronOwnerClient,
} from "./cron-human-owner.js";
import { assertValidCronUpdatePatch, captureCronCreatorSession } from "./cron-input-validation.js";
import { assertCronReadCurrent, respondInvalidCronParams } from "./cron-job-access.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayClient, GatewayRequestHandler } from "./types.js";

const reviewedJobs = z.strictObject({
  jobs: z.array(z.strictObject({ id: z.string().min(1), revision: z.string().min(1) })).min(1),
});

function recoveryProfile(client: GatewayClient | null) {
  if (
    !client?.internal?.authenticatedOperator ||
    !isDirectGatewayUserClient(client) ||
    !isDirectCronOwnerClient(client)
  ) {
    return undefined;
  }
  const principal = client?.internal?.openclawIdPrincipal;
  if (
    principal
      ? principal.kind === "node" ||
        !principal.authority ||
        !("v" in principal.authority) ||
        !isOpenClawIdTunnelPrincipalCurrent(principal)
      : !client?.internal?.isLocalClient
  ) {
    return undefined;
  }
  return client?.authenticatedUserProfile?.profileId;
}

function canRecover(client: GatewayClient | null, profileId: string, job: CronStoredJob) {
  return suspendedCronProfile(job) === profileId && canHumanManageCronJob(client, job);
}

export const cronListSuspendedHandler: GatewayRequestHandler = async (request) => {
  const { client, context, respond, params } = request;
  if (Object.keys(params).length) {
    respondInvalidCronParams(respond, "cron.listSuspended", "No parameters expected.");
    return;
  }
  if (!recoveryProfile(client)) {
    respond(true, { jobs: [] }, undefined);
    return;
  }
  await context.cron.status();
  assertCronReadCurrent(request);
  const profileId = recoveryProfile(client);
  const jobs = (context.cron.getLoadedJobs() ?? []).flatMap((job) =>
    profileId && job.openClawIdSuspension && canRecover(client, profileId, job)
      ? [
          {
            id: job.id,
            revision: resolveCronJobConfigRevision(job),
            name: job.displayName || job.name,
            wasEnabled: job.openClawIdSuspension.wasEnabled,
            ...(requiresCronRecreation(job) ? { recreate: true } : {}),
          },
        ]
      : [],
  );
  respond(true, { jobs }, undefined);
};

export const cronReauthorizeHandler: GatewayRequestHandler = async (request) => {
  const { client, context, respond, params } = request;
  const parsed = reviewedJobs.safeParse(params);
  if (
    !parsed.success ||
    new Set(parsed.data.jobs.map((job) => job.id)).size !== parsed.data.jobs.length
  ) {
    respondInvalidCronParams(
      respond,
      "cron.reauthorize",
      "Review the paused automations and submit each ID and revision once.",
    );
    return;
  }
  const profileId = recoveryProfile(client);
  if (!profileId) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.FORBIDDEN,
        "Sign in again on this claw to review your paused automations.",
      ),
    );
    return;
  }
  const cron = context.cron;
  if (!cron.reauthorizeOpenClawIdJobs) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "The automation scheduler is unavailable."),
    );
    return;
  }
  const authority = readGatewayRequestMutationAuthority(request);
  const assertCurrent = () => {
    authority.assertCurrent();
    if (profileId !== recoveryProfile(client)) {
      throw new Error("The signed-in profile changed. Review the paused automations again.");
    }
  };
  assertCurrent();
  await cron.status();
  const current = new Map(cron.getLoadedJobs()?.map((job) => [job.id, job]));
  const cfg = context.getRuntimeConfig();
  const prepared: CronReauthorization[] = [];
  const skipped: CronReauthorizationResult["skipped"] = [];
  const release: (() => void)[] = [];
  const sources = new Set<AbortSignal>();
  try {
    for (const { id, revision } of parsed.data.jobs) {
      assertCurrent();
      const job = current.get(id);
      if (!job || !canRecover(client, profileId, job)) {
        skipped.push({ id, reason: "unavailable" });
      } else if (resolveCronJobConfigRevision(job) !== revision) {
        skipped.push({ id, reason: "changed" });
      } else if (job.state.runningAtMs !== undefined) {
        skipped.push({ id, reason: "running" });
      } else if (job.streamSandbox) {
        skipped.push({ id, reason: "approval-required" });
      } else {
        try {
          const patch = { enabled: true };
          assertHumanCronExecutionAccess(client, job, patch);
          assertCronModelJobAllowed(client, cfg, job, patch);
          const defaultAgentId = cron.getDefaultAgentId();
          const next = await assertValidCronUpdatePatch({
            cfg,
            defaultAgentId,
            currentJob: job,
            patch,
          });
          await assertHumanCronTargetAccess(client, cfg, job, next, defaultAgentId);
          const capture = await captureCronCreatorSession(
            next,
            undefined,
            {
              ...request,
              onOperatorAuthority: ({ signal }) => {
                if (signal) {
                  sources.add(signal);
                }
              },
              captureIndependentOperatorSource: true,
              captureNativeStreamSource: job.schedule.kind === "stream" ? true : undefined,
            },
            cfg,
          );
          if (capture.disposeOperatorSource) {
            release.push(capture.disposeOperatorSource);
          }
          if (!capture.operatorSource || capture.operatorSource.snapshot.profileId !== profileId) {
            skipped.push({ id, reason: "unavailable" });
            continue;
          }
          if (capture.sourceConversation) {
            next.sourceConversation = capture.sourceConversation;
          }
          prepared.push({
            id,
            revision,
            operatorSource: capture.operatorSource,
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(next),
            sourceConversation: capture.sourceConversation,
            streamOperatorSource: capture.streamOperatorSource,
          });
        } catch (error) {
          if (!(error instanceof TypeError || error instanceof RangeError)) {
            throw error;
          }
          skipped.push({ id, reason: "approval-required" });
        }
      }
    }
    assertCurrent();
    const result = await cron.reauthorizeOpenClawIdJobs(prepared, () => {
      assertCurrent();
      for (const source of sources) {
        source.throwIfAborted();
      }
    });
    respond(
      true,
      { restored: result.restored, skipped: [...skipped, ...result.skipped] },
      undefined,
    );
  } finally {
    for (const dispose of release) {
      dispose();
    }
  }
};

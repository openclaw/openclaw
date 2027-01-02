import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  sessionCreatorProfileId,
  sessionIsolationProfileId,
} from "../../config/sessions/session-entry-provenance.js";
import { readOperatorRefusalCause } from "../../gateway/operator-refusal.js";
import { createCronCreatorAgentCheck } from "../agent-availability.js";
import { resolveCronJobEffectiveAgentId } from "../agent-id.js";
import { assertCronBindApplies } from "../bind-parent.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronDeclarationOwnedBy } from "../declaration-owner.js";
import {
  resolveCronDeliveryDefaultsScope,
  resolveCronDeliveryFields,
} from "../delivery-defaults.js";
import { cronChatTarget } from "../delivery-target-validation.js";
import { resolveCronOwnerTransferError, retireTransferredCronAuthority } from "../human-owner.js";
import {
  decodePluginCommandSchedule,
  isPluginCommandScheduleCapPeer,
  MAX_ACTIVE_PLUGIN_COMMAND_SCHEDULES_PER_PARENT,
} from "../plugin-command-schedule.js";
import { toPublicCronJob } from "../public-job.js";
import { CRON_CREATOR_CHANNEL_RECOVERY } from "../scheduled-tool-policy.js";
import { declarativeFields, declaredDeliveryFields } from "../service/jobs-declarative.js";
import {
  applyCronStreamSandboxTarget,
  cloneCronJobForMutation,
  finalizeUpdatedJob,
} from "../service/jobs-mutation.js";
import { recomputeSingleJobForMaintenance } from "../service/jobs-scheduling.js";
import {
  applyCronSaver,
  reconcileCronChannelRequesterAuthority,
  reconcileRuntimeAuthority,
  resolveCronRequesterExecutionRevision,
} from "../service/jobs-tool-policy.js";
import { assertFailureDestinationSupport } from "../service/jobs-validation.js";
import { applyDeclarativeJobSpec, createJob, prepareCronUpdateDraft } from "../service/jobs.js";
import {
  selectOpenClawIdJobs,
  requiresCronRecreation,
  suspendedCronProfile,
} from "../service/openclaw-id-impact.js";
import { applyStandaloneCronJob } from "../standalone.js";
import { type CronCreatorChannelCheck, resolveCronCreatorReauthorization } from "../tools-allow.js";
import type { CronStoredJob, CronStoreFile } from "../types.js";
import type {
  CronJobMutation,
  CronJobMutationPlan,
  CronJobMutationSnapshot,
} from "./job-mutations.types.js";
import { createCronMutationLogger } from "./runtime-mutation.worker.js";
import { GUEST_CREATE_REFUSED } from "./saved-login-retirement.js";
import type { CronSchedulerConfig } from "./scheduler-actor.types.js";

type CronJobMutationContext = Pick<
  CronSchedulerConfig,
  "defaultAgentId" | "cronConfig" | "configuredChannels" | "userTimezone"
> & {
  nowMs: number;
  requireCreatorChannels?: (jobId: string, check: CronCreatorChannelCheck) => void;
  checkDeclarationMatch?: (job: CronStoredJob) => void;
};

export function createCronCreatorChannelGuard(
  snapshot: CronJobMutationSnapshot,
  isAvailable: (agentId: string) => boolean,
) {
  const available = createCronCreatorAgentCheck(
    snapshot.scheduler?.config.defaultAgentId,
    isAvailable,
  );
  return (jobId: string, check: CronCreatorChannelCheck) => {
    const confirmed = snapshot.confirmedChannels?.get(jobId);
    if (check.turnAccountId && confirmed?.turnAccountId !== check.turnAccountId) {
      throw new TypeError(
        "This automation needs its creator channel or a route that supports its scheduled account. Set delivery.channel and delivery.to, or choose a conversation on a channel where that account is configured. No changes were saved.",
      );
    }
    if (!isDeepStrictEqual(confirmed, check) || !available(check)) {
      throw cronCreatorChannelRequiredError();
    }
  };
}

function creatorRequirements(job: CronStoredJob, snapshot: CronJobMutationContext) {
  return resolveCronCreatorReauthorization(job, () => {
    const defaults = resolveCronDeliveryDefaultsScope(
      snapshot.cronConfig,
      job,
      snapshot.defaultAgentId,
    );
    if (!defaults.agentId) {
      return undefined;
    }
    return {
      agentId: defaults.agentId,
      route: cronChatTarget(job, resolveCronDeliveryFields(job, defaults)),
    };
  });
}

function cronCreatorChannelRequiredError() {
  return new TypeError(
    `This automation needs its creator channel. No changes were saved. ${CRON_CREATOR_CHANNEL_RECOVERY}`,
  );
}

function commandDeclarationDefinition(job: CronStoredJob): unknown {
  const {
    id: _id,
    createdAtMs: _createdAtMs,
    updatedAtMs: _updatedAtMs,
    state: _state,
    payloadSource: _payloadSource,
    ...definition
  } = toPublicCronJob(job);
  // eslint-disable-next-line unicorn/prefer-structured-clone
  return JSON.parse(JSON.stringify(definition));
}

const PREVIOUS_OWNER_REFUSALS: ReadonlySet<string> = new Set([
  "channel-access-ended",
  "requester-access-ended",
  "sign-in-ended",
  "role-denies",
  "agent-not-in-role",
  "automation-host-sandbox-required",
  "invitation-ended",
  "automation-owner-removed",
  "automation-owner-unrecorded",
]);

export function planCronJobMutation(
  previous: CronStoreFile,
  mutation: CronJobMutation,
  snapshot: CronJobMutationContext,
  prepareDelivery?: (previousJob: CronStoredJob, nextJob: CronStoredJob) => void,
): CronJobMutationPlan {
  const next: CronStoreFile = { version: 1, jobs: [...previous.jobs] };
  const plan: CronJobMutationPlan = { previous, next, notifications: [], logs: [] };
  const { nowMs: now, defaultAgentId, cronConfig, configuredChannels, userTimezone } = snapshot;
  if (mutation.kind === "reauthorize-openclaw-id") {
    const result: NonNullable<CronJobMutationPlan["reauthorization"]> = {
      restored: [],
      skipped: [],
    };
    plan.reauthorization = result;
    const indexes = new Map(previous.jobs.map((job, index) => [job.id, index]));
    for (const { id, revision, ...source } of mutation.jobs) {
      const index = indexes.get(id);
      const job = index === undefined ? undefined : next.jobs[index];
      if (
        index === undefined ||
        !job?.openClawIdSuspension ||
        suspendedCronProfile(job) !== source.saver.profileId
      ) {
        result.skipped.push({ id, reason: "unavailable" });
      } else if (resolveCronJobConfigRevision(job) !== revision) {
        result.skipped.push({ id, reason: "changed" });
      } else if (job.state.runningAtMs !== undefined) {
        result.skipped.push({ id, reason: "running" });
      } else if (requiresCronRecreation(job) || job.pluginCommand !== undefined) {
        result.skipped.push({ id, reason: "approval-required" });
      } else {
        try {
          const updated = planCronJobMutation(
            { version: 1, jobs: [job] },
            {
              kind: "update",
              id,
              patch: { enabled: true },
              options: {
                ...source,
                captured: false,
                reauthorizeOpenClawId: true,
              },
            },
            snapshot,
          ).job;
          if (!updated || updated.enabled !== job.openClawIdSuspension.wasEnabled) {
            throw new TypeError("This automation requires separate approval.");
          }
          next.jobs[index] = updated;
          result.restored.push({ id, enabled: updated.enabled });
        } catch (error) {
          if (!(error instanceof TypeError || error instanceof RangeError)) {
            throw error;
          }
          result.skipped.push({ id, reason: "approval-required" });
        }
      }
    }
    return plan;
  }
  if (mutation.kind === "suspend-openclaw-id") {
    const affected = new Set(selectOpenClawIdJobs(previous.jobs, mutation.lineage));
    next.jobs = previous.jobs.map((job) => {
      if (job.openClawIdSuspension || !affected.has(job)) {
        return job;
      }
      const nextJob = cloneCronJobForMutation(job);
      nextJob.openClawIdSuspension = { ...mutation.lineage, wasEnabled: job.enabled ?? true };
      nextJob.enabled = false;
      finalizeUpdatedJob({
        job,
        nextJob,
        now,
        schedulingInputsRequested: true,
        disableRequested: true,
        scheduleChanged: false,
        isJobActive: () => job.state.runningAtMs !== undefined,
      });
      delete nextJob.state.nextRunAtMs;
      return nextJob;
    });
    return plan;
  }
  if (mutation.kind === "remove") {
    const ids = new Set(mutation.ids);
    next.jobs = next.jobs.filter((job) => !ids.has(job.id));
    if (mutation.retiredThroughMs !== undefined) {
      return plan;
    }
  } else {
    const options = mutation.options;
    const validation = { ...options, defaultAgentId, cronConfig, configuredChannels };
    let previousJob: CronStoredJob | undefined;
    let nextJob: CronStoredJob;
    if (mutation.kind === "add") {
      if (Object.hasOwn(mutation.input, "pluginCommand")) {
        throw new Error("plugin command schedules require private creation options");
      }
      const pluginCommand =
        options.pluginCommand === undefined
          ? undefined
          : decodePluginCommandSchedule(options.pluginCommand);
      const key = normalizeOptionalString(mutation.input.declarationKey);
      if (mutation.input.activationPending && key) {
        throw new TypeError("A script copy cannot replace an existing declaration.");
      }
      const matches = key
        ? previous.jobs.filter((job) => {
            if (
              job.declarationKey !== key ||
              (options.keepDeclarationFor &&
                !cronDeclarationOwnedBy(job, options.keepDeclarationFor))
            ) {
              return false;
            }
            const visible = !mutation.matchingJobIds || mutation.matchingJobIds.includes(job.id);
            if (options.keepDeclarationFor && !visible) {
              throw new Error("cron declarationKey is unavailable in the current scope; retry");
            }
            return visible;
          })
        : [];
      if (matches.length > 1) {
        throw new Error(`cron declarationKey is ambiguous within caller scope: ${key}`);
      }
      previousJob = matches[0];
      if (previousJob?.openClawIdSuspension) {
        throw new TypeError(
          "This automation is paused because the OpenClaw ID was reset. Open the OpenClaw ID settings, review the paused automations and choose “Turn all back on”.",
        );
      }
      if (previousJob && options.keepDeclarationFor) {
        plan.job = previousJob;
        plan.created = false;
        plan.updated = false;
        return plan;
      }
      if (previousJob && (previousJob.pluginCommand !== undefined || pluginCommand !== undefined)) {
        const existingCommandJob = previousJob;
        const candidate = createJob(
          { deps: { nowMs: () => existingCommandJob.createdAtMs, defaultAgentId, cronConfig } },
          mutation.input,
          {
            ...validation,
            createdActor: previousJob.createdActor ?? options.createdActor,
            scheduledToolPolicy: options.scheduledToolPolicy ?? undefined,
          },
        );
        applyCronStreamSandboxTarget(candidate, options.streamSandbox);
        if (
          !isDeepStrictEqual(previousJob.pluginCommand, pluginCommand) ||
          !isDeepStrictEqual(
            commandDeclarationDefinition(previousJob),
            commandDeclarationDefinition(candidate),
          ) ||
          Object.keys(mutation.input.state ?? {}).length > 0
        ) {
          throw new Error(
            "plugin command declaration already exists and cannot be changed or rearmed",
          );
        }
        plan.job = previousJob;
        plan.created = false;
        plan.updated = false;
        return plan;
      }
      if (
        pluginCommand &&
        previous.jobs.filter((job) =>
          isPluginCommandScheduleCapPeer(
            job,
            pluginCommand,
            now,
            options.pluginCommandSourceDigest,
          ),
        ).length >= MAX_ACTIVE_PLUGIN_COMMAND_SCHEDULES_PER_PARENT
      ) {
        throw new Error(
          `plugin command schedules are limited to ${MAX_ACTIVE_PLUGIN_COMMAND_SCHEDULES_PER_PARENT} active jobs per plugin and parent session`,
        );
      }
      if (previousJob) {
        snapshot.checkDeclarationMatch?.(previousJob);
        nextJob = cloneCronJobForMutation(previousJob);
        plan.declaration = applyDeclarativeJobSpec(nextJob, mutation.input, {
          ...validation,
          scheduledToolPolicy: options.scheduledToolPolicy ?? undefined,
          enabledExplicit: options.enabledExplicit === true,
          nowMs: now,
        });
        prepareDelivery?.(previousJob, nextJob);
        Object.assign(nextJob, options.declaredAlert);
        applyCronStreamSandboxTarget(nextJob, options.streamSandbox);
        finalizeUpdatedJob({
          job: previousJob,
          nextJob,
          now,
          schedulingInputsRequested: true,
          scheduleChanged: !isDeepStrictEqual(previousJob.schedule, nextJob.schedule),
          explicitTriggerState: mutation.input.state,
          isJobActive: () => previousJob?.state.runningAtMs !== undefined,
          userTimezone,
        });
      } else {
        if (options.saver?.guestLimit) {
          throw new TypeError(GUEST_CREATE_REFUSED);
        }
        if (next.jobs.some((job) => job.id === mutation.input.id)) {
          throw new Error(`cron job already exists: ${mutation.input.id}`);
        }
        nextJob = createJob(
          { deps: { nowMs: () => now, defaultAgentId, cronConfig } },
          mutation.input,
          {
            ...validation,
            createdAtMs: mutation.createdAtMs,
            userTimezone,
            createdActor: options.createdActor,
            scheduledToolPolicy: options.scheduledToolPolicy ?? undefined,
          },
        );
        applyCronStreamSandboxTarget(nextJob, options.streamSandbox);
        if (pluginCommand) {
          nextJob.pluginCommand = pluginCommand;
          nextJob.state.pluginCommandRuns = 0;
          if (options.pluginCommandSourceDigest) {
            nextJob.state.pluginCommandBinding = {
              hostProcessId: pluginCommand.hostProcessId,
              pluginIncarnation: pluginCommand.pluginIncarnation,
              sourceDigest: options.pluginCommandSourceDigest,
            };
          }
        }
        if (options.createdActor) {
          nextJob.createdActor = options.createdActor;
          const ownerProfileId =
            sessionCreatorProfileId(options.createdActor) ??
            sessionIsolationProfileId(options.createdActor);
          if (ownerProfileId) {
            nextJob.ownerProfileId = ownerProfileId;
          }
        }
        if (options.sourceConversation) {
          nextJob.sourceConversation = options.sourceConversation;
        }
        if (options.skillLibrarySelections) {
          nextJob.skillLibrarySelections = options.skillLibrarySelections;
        }
      }
    } else {
      previousJob = previous.jobs.find((job) => job.id === mutation.id);
      if (!previousJob) {
        throw new Error(`unknown cron job id: ${mutation.id}`);
      }
      if (
        previousJob.pluginCommand !== undefined &&
        (mutation.patch.enabled !== false || Object.keys(mutation.patch).length !== 1)
      ) {
        throw new Error("plugin command jobs can only be disabled or removed, not edited");
      }
      if (
        options.expectedOfferedOwner &&
        previousJob.pendingOwnerProfileId !== options.expectedOfferedOwner
      ) {
        throw new TypeError("This automation is no longer offered to you. Refresh and try again.");
      }
      nextJob = cloneCronJobForMutation(previousJob);
      if (options.makeStandalone) {
        if (
          Object.keys(mutation.patch).length > 0 ||
          options.sourceConversation ||
          options.bindSourceConversation ||
          options.expectedOfferedOwner !== undefined ||
          options.retireTemporary ||
          options.adoptPersonalOwner ||
          options.runtimeAuthority ||
          options.toolsAllowProvenance ||
          options.toolsAllowExecTarget ||
          options.scheduledToolPolicy !== undefined ||
          options.reauthorizeOpenClawId ||
          options.watchedCommandExited
        ) {
          throw new TypeError("Make this automation standalone separately from other edits.");
        }
        applyStandaloneCronJob(nextJob, { cronConfig, defaultAgentId });
        nextJob.ownerProfileId = options.makeStandalone.ownerProfileId;
        if (
          previousJob.ownerProfileId !== options.makeStandalone.storedOwnerProfileId ||
          options.saver?.profileId !== nextJob.ownerProfileId ||
          options.saver?.unsigned !== false ||
          options.saver.guestLimit ||
          options.makeStandalone.executionRevision !==
            resolveCronRequesterExecutionRevision(nextJob)
        ) {
          throw new TypeError(
            "Making an automation standalone requires fresh independent authorization from its current owner.",
          );
        }
      }
      if (previousJob.openClawIdSuspension) {
        const profileId = suspendedCronProfile(previousJob);
        if (
          !options.reauthorizeOpenClawId ||
          mutation.patch.enabled !== true ||
          Object.keys(mutation.patch).length !== 1 ||
          previousJob.state.runningAtMs !== undefined ||
          !profileId ||
          profileId !== options.saver?.profileId ||
          (previousJob.streamSandbox && !options.streamSandbox)
        ) {
          throw new TypeError(
            "This automation is paused because the OpenClaw ID was reset. Open the OpenClaw ID settings, review the paused automations and choose “Turn all back on”.",
          );
        }
        delete nextJob.openClawIdSuspension;
      }
      if (mutation.patch.ownerProfileId !== undefined) {
        delete nextJob.pendingOwnerProfileId;
      }
      const patch = previousJob.openClawIdSuspension
        ? { enabled: previousJob.openClawIdSuspension.wasEnabled }
        : mutation.patch;
      if (!options.makeStandalone) {
        prepareCronUpdateDraft(nextJob, patch, { ...validation, scheduleValidationNowMs: now });
      }
      if (options.bindSourceConversation) {
        assertCronBindApplies(previousJob, options.bindSourceConversation);
        nextJob.sourceConversation = { ...options.bindSourceConversation };
      }
      applyCronStreamSandboxTarget(nextJob, options.streamSandbox);
      if (options.makeStandalone) {
        nextJob.updatedAtMs = now;
      } else {
        prepareDelivery?.(previousJob, nextJob);
        if (nextJob.delivery && options.preparedFailureDestination) {
          nextJob.delivery.failureDestination = options.preparedFailureDestination;
          assertFailureDestinationSupport(nextJob);
        }
        if (
          previousJob.failureDeliveryIntent &&
          (patch.delivery?.failureDestination?.to !== undefined ||
            !isDeepStrictEqual(
              declaredDeliveryFields(previousJob.delivery),
              declaredDeliveryFields(nextJob.delivery),
            ) ||
            previousJob.agentId !== nextJob.agentId ||
            previousJob.sessionKey !== nextJob.sessionKey ||
            previousJob.sessionTarget !== nextJob.sessionTarget ||
            previousJob.ownerProfileId !== nextJob.ownerProfileId)
        ) {
          delete nextJob.failureDeliveryIntent;
        }
        if (options.failureDeliveryIntent) {
          nextJob.failureDeliveryIntent = options.failureDeliveryIntent;
        }
        finalizeUpdatedJob({
          job: previousJob,
          nextJob,
          now,
          schedulingInputsRequested:
            mutation.patch.sessionTarget !== undefined ||
            "sessionKey" in mutation.patch ||
            "agentId" in mutation.patch ||
            mutation.patch.payload !== undefined ||
            mutation.patch.schedule !== undefined ||
            options.streamSandbox !== undefined ||
            mutation.patch.enabled !== undefined ||
            "trigger" in mutation.patch ||
            "pacing" in mutation.patch,
          scheduleChanged: mutation.patch.schedule !== undefined,
          disableRequested: patch.enabled === false,
          explicitTriggerState: mutation.patch.state,
          streamRestartExhaustedRequested: mutation.patch.state?.streamRestartExhausted === true,
          isJobActive: () => previousJob?.state.runningAtMs !== undefined,
          userTimezone,
        });
        if (options.retireTemporary) {
          if (
            previousJob.lifetime !== "temporary" ||
            patch.enabled !== false ||
            nextJob.enabled ||
            nextJob.lifetime !== "temporary"
          ) {
            throw new TypeError("Refresh the temporary automation and review it again.");
          }
          nextJob.state.retiredAtMs ??= now;
        }
      }
      if (options.watchedCommandExited) {
        nextJob.state.oneShotEnded = true;
      }
    }
    if (previousJob?.pluginCommand !== undefined) {
      plan.job = nextJob;
      plan.created = false;
      plan.updated = true;
      next.jobs = next.jobs.map((job) => (job.id === nextJob.id ? nextJob : job));
      return plan;
    }
    if (
      mutation.kind === "update" &&
      (options.inferenceBinding === null ||
        Object.hasOwn(mutation.patch, "agentId") ||
        (mutation.patch.payload && Object.hasOwn(mutation.patch.payload, "model")))
    ) {
      delete nextJob.inferenceBinding;
    }
    const explicitlyMutatesToolsAllow =
      mutation.kind === "add"
        ? mutation.input.payload.toolsAllow !== undefined
        : mutation.patch.payload !== undefined &&
          Object.hasOwn(mutation.patch.payload, "toolsAllow");
    reconcileRuntimeAuthority({
      job: nextJob,
      captured: options.captured,
      runtimeAuthority: options.runtimeAuthority,
      explicitlyMutatesToolsAllow,
    });
    if (nextJob.runtimeAuthority) {
      delete nextJob.inferenceBinding;
    }
    if (
      nextJob.payload.kind !== "systemEvent" ||
      nextJob.runtimeAuthority ||
      nextJob.runtimeAuthorityRecoveryRequired
    ) {
      delete nextJob.systemEventAccount;
    }
    reconcileCronChannelRequesterAuthority({
      job: nextJob,
      previousJob: options.makeStandalone
        ? undefined
        : previousJob && options.bindSourceConversation
          ? { ...previousJob, sourceConversation: nextJob.sourceConversation }
          : previousJob,
      toolsAllowProvenance: options.toolsAllowProvenance,
      reauthorize: mutation.kind === "add" || explicitlyMutatesToolsAllow,
      reauthorizeCallerOrigin: mutation.kind === "update" && explicitlyMutatesToolsAllow,
    });
    resolveCronJobEffectiveAgentId(nextJob, defaultAgentId);
    const changedOwner =
      !options.makeStandalone &&
      previousJob !== undefined &&
      nextJob.ownerProfileId !== previousJob.ownerProfileId;
    applyCronSaver({
      job: nextJob,
      previousJob: options.makeStandalone ? undefined : previousJob,
      saver: options.saver,
    });
    if (!changedOwner) {
      // An unchanged requirement lets the owner edit a blocked job. Changing
      // the script owner or target conversation requires fresh evidence.
      const required = nextJob.enabled && creatorRequirements(nextJob, snapshot);
      if (
        required &&
        (previousJob
          ? !previousJob.enabled ||
            explicitlyMutatesToolsAllow ||
            !isDeepStrictEqual(required, creatorRequirements(previousJob, snapshot))
          : required !== true && required.turnAccountId)
      ) {
        if (required === true || !snapshot.requireCreatorChannels) {
          throw cronCreatorChannelRequiredError();
        }
        snapshot.requireCreatorChannels(nextJob.id, required);
      }
    }
    if (changedOwner) {
      if (previousJob?.runtimeAuthority) {
        throw new TypeError(
          "This automation needs its new owner's app authorization before it can transfer.",
        );
      }
      retireTransferredCronAuthority(nextJob);
      delete nextJob.systemEventAccount;
      const failure = nextJob.state.lastError;
      if (
        PREVIOUS_OWNER_REFUSALS.has(readOperatorRefusalCause(failure) ?? "") ||
        (failure?.startsWith("This automation ") && failure.includes("take it over"))
      ) {
        delete nextJob.state.lastError;
      }
    }
    const transferError =
      previousJob && !previousJob.enabled && nextJob.enabled
        ? resolveCronOwnerTransferError(nextJob)
        : undefined;
    if (transferError) {
      throw new TypeError(transferError);
    }
    if (
      nextJob.state.review?.offer &&
      nextJob.state.review.configRevision !== resolveCronJobConfigRevision(nextJob)
    ) {
      const { offer: _staleOffer, ...review } = nextJob.state.review;
      nextJob.state.review = review;
    }
    plan.created = !previousJob;
    plan.updated =
      previousJob !== undefined &&
      (mutation.kind === "update" ||
        !isDeepStrictEqual(
          declarativeFields(previousJob, options.enabledExplicit === true),
          declarativeFields(nextJob, options.enabledExplicit === true),
        ));
    if (!previousJob) {
      next.jobs.push(nextJob);
    } else if (plan.updated) {
      next.jobs = next.jobs.map((job) => (job.id === nextJob.id ? nextJob : job));
    }
    plan.job = nextJob;
  }
  if (mutation.kind === "remove" || plan.created) {
    next.jobs = next.jobs.map((job) => (job === plan.job ? job : cloneCronJobForMutation(job)));
    const policy = { deps: { nowMs: () => now, log: createCronMutationLogger(plan.logs) } };
    const reservations = new Map(
      next.jobs.flatMap((job) =>
        job.state.queuedAtMs === undefined
          ? []
          : [[job.id, { markerAtMs: job.state.queuedAtMs, preserveWhenDisabled: true }] as const],
      ),
    );
    for (const job of next.jobs) {
      recomputeSingleJobForMaintenance(
        policy,
        job,
        { deferredNotifications: plan.notifications },
        {
          reservations,
          isJobActive: (id) =>
            next.jobs.some(
              (candidate) => candidate.id === id && candidate.state.runningAtMs !== undefined,
            ),
        },
      );
    }
  }
  return plan;
}

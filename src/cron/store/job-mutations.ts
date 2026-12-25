import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  sessionCreatorProfileId,
  sessionIsolationProfileId,
} from "../../config/sessions/session-entry-provenance.js";
import { AutomationEditError } from "../../gateway/operator-refusal.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { resolveCronJobEffectiveAgentId } from "../agent-id.js";
import { assertCronBindApplies } from "../bind-parent.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronDeclarationOwnedBy } from "../declaration-owner.js";
import { resolveScheduledRequester } from "../execution-context.js";
import {
  assertCronOwnerAccountReplacementSupported,
  clearCronOwnerAccountPins,
  replaceCronOwnerAccountAuthority,
  resolveCronOwnerTransferRecoveryError,
  retireTransferredCronAuthority,
} from "../human-owner.js";
import {
  cronPersonalProfileMatchesOwner,
  retainCronOperatorSource,
} from "../operator-source-retention.js";
import {
  decodePluginCommandSchedule,
  isPluginCommandScheduleCapPeer,
  MAX_ACTIVE_PLUGIN_COMMAND_SCHEDULES_PER_PARENT,
} from "../plugin-command-schedule.js";
import { toPublicCronJob } from "../public-job.js";
import { declarativeFields } from "../service/jobs-declarative.js";
import {
  applyCronStreamSandboxTarget,
  cloneCronJobForMutation,
  finalizeUpdatedJob,
} from "../service/jobs-mutation.js";
import { recomputeSingleJobForMaintenance } from "../service/jobs-scheduling.js";
import {
  canRetainCronRecipientSource,
  clearCronInferenceBinding,
  cronPendingAssignmentChangesExecution,
  cronJobUsesCurrentOwnerAccount,
  resolveCronExecutionChanges,
  isCronReceivingOwnerSource,
  reconcileCronChannelRequesterAuthority,
  reconcileCronOperatorSource,
  reconcileCronRuntimeRequesterAuthority,
  resolveCronOperatorExecutionRevision,
  reconcileRuntimeAuthority,
} from "../service/jobs-tool-policy.js";
import { applyDeclarativeJobSpec, applyJobPatch, createJob } from "../service/jobs.js";
import {
  matchesOpenClawIdJob,
  requiresCronRecreation,
  suspendedCronProfile,
} from "../service/openclaw-id-impact.js";
import { cronUpdateRequiresStreamExecAuthority } from "../stream-exec-authority.js";
import { decodeCronStreamOperatorSource } from "../stream-operator-source.js";
import { resolveCronAuthenticatedChannelRequester } from "../tools-allow-provenance.js";
import type { CronStoredJob, CronStoreFile } from "../types.js";
import type { CronJobMutation, CronJobMutationPlan } from "./job-mutations.types.js";
import { createCronMutationLogger } from "./runtime-mutation.worker.js";
import type { CronSchedulerConfig } from "./scheduler-actor.types.js";

function applyCronStreamOperatorSource(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  source?: CronStoredJob["streamOperatorSource"];
  patch: Record<string, unknown>;
}): void {
  const { job, previousJob, source, patch } = params;
  if (job.schedule.kind !== "stream" || job.streamSandbox) {
    delete job.streamOperatorSource;
    return;
  }
  if (
    source !== undefined &&
    (!previousJob || cronUpdateRequiresStreamExecAuthority(patch, previousJob))
  ) {
    job.streamOperatorSource = decodeCronStreamOperatorSource(source);
  }
}

type CronJobMutationContext = Pick<
  CronSchedulerConfig,
  "defaultAgentId" | "cronConfig" | "configuredChannels" | "userTimezone" | "openClawIdEnabled"
> & {
  nowMs: number;
  runtimeAuthorityPending?: boolean;
  resolveProfileId?: (profileId: string) => string | undefined;
};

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
        suspendedCronProfile(job) !== source.operatorSource.snapshot.profileId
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
                operatorSourceCaptured: true,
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
    next.jobs = previous.jobs.map((job) => {
      if (job.openClawIdSuspension) {
        return job;
      }
      const affected = matchesOpenClawIdJob(job, mutation.lineage);
      if (affected === null) {
        throw new Error(
          "Cannot determine automation authority. Reauthorize the missing source before reset.",
        );
      }
      if (!affected) {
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
  } else {
    const options = mutation.options;
    const validation = { ...options, defaultAgentId, cronConfig, configuredChannels };
    let previousJob: CronStoredJob | undefined;
    let nextJob: CronStoredJob;
    let requestedExecutionRevision: string | undefined;
    let preservingOwnAccount = false;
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
          "Reauthorize this automation after the OpenClaw ID reset before replacing it.",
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
        nextJob = cloneCronJobForMutation(previousJob);
        applyDeclarativeJobSpec(nextJob, mutation.input, {
          ...validation,
          scheduledToolPolicy: options.scheduledToolPolicy ?? undefined,
          enabledExplicit: options.enabledExplicit === true,
          nowMs: now,
        });
        clearCronInferenceBinding(
          previousJob,
          nextJob,
          undefined,
          defaultAgentId,
          options.inferenceBinding === null,
        );
        prepareDelivery?.(previousJob, nextJob);
        Object.assign(nextJob, options.declaredAlert);
        applyCronStreamSandboxTarget(nextJob, options.streamSandbox);
        applyCronStreamOperatorSource({
          job: nextJob,
          previousJob,
          source: options.streamOperatorSource,
          patch: {
            schedule: nextJob.schedule,
            ...(options.enabledExplicit ? { enabled: nextJob.enabled } : {}),
          },
        });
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
        applyCronStreamOperatorSource({
          job: nextJob,
          previousJob,
          source: options.streamOperatorSource,
          patch: {
            schedule: nextJob.schedule,
            ...(options.enabledExplicit ? { enabled: nextJob.enabled } : {}),
          },
        });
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
      if (options.executionAccount === "self") {
        assertCronOwnerAccountReplacementSupported(previousJob);
      }
      if (previousJob.openClawIdSuspension) {
        const captured = options.operatorSource;
        const profileId = suspendedCronProfile(previousJob);
        if (
          !options.reauthorizeOpenClawId ||
          !options.operatorSourceCaptured ||
          !captured ||
          mutation.patch.enabled !== true ||
          Object.keys(mutation.patch).length !== 1 ||
          previousJob.state.runningAtMs !== undefined ||
          !profileId ||
          profileId !== captured.snapshot.profileId ||
          (previousJob.schedule.kind === "stream" &&
            !(previousJob.streamSandbox ? options.streamSandbox : options.streamOperatorSource))
        ) {
          throw new TypeError(
            "Reauthorize this automation from its original account with the current revision after the OpenClaw ID reset.",
          );
        }
        delete nextJob.openClawIdSuspension;
      }
      if (options.offerOwnerProfileId !== undefined) {
        if (options.offerOwnerProfileId) {
          nextJob.pendingOwnerProfileId = options.offerOwnerProfileId;
        } else {
          delete nextJob.pendingOwnerProfileId;
        }
      }
      if (options.adoptPersonalOwner) {
        nextJob.owner = options.adoptPersonalOwner;
      }
      const destination = mutation.patch.ownerProfileId;
      const changingOwner = destination !== undefined && destination !== previousJob.ownerProfileId;
      if (options.executionAccount === "self") {
        const owner = previousJob.ownerProfileId;
        const canReplaceAccount =
          operatorScopeSatisfied("operator.admin", options.operatorSource?.snapshot.scopes ?? []) ||
          cronPersonalProfileMatchesOwner(destination, owner, snapshot.resolveProfileId);
        if (
          !options.operatorSourceCaptured ||
          !isCronReceivingOwnerSource(
            options.operatorSource,
            destination,
            previousJob,
            mutation.patch,
          ) ||
          !canReplaceAccount
        ) {
          throw new TypeError(
            "The signed-in personal owner or an administrator must authorize this automation.",
          );
        }
      }
      let patch = previousJob.openClawIdSuspension
        ? { enabled: previousJob.openClawIdSuspension.wasEnabled }
        : mutation.patch;
      if (
        changingOwner &&
        previousJob.enabled &&
        !(
          Object.keys(mutation.patch).length === 1 &&
          canRetainCronRecipientSource(previousJob, destination)
        ) &&
        !(
          options.operatorSourceCaptured &&
          isCronReceivingOwnerSource(
            options.operatorSource,
            destination,
            previousJob,
            mutation.patch,
          )
        )
      ) {
        nextJob.pendingOwnerProfileId = destination;
        const { ownerProfileId: _proposed, ...otherEdits } = mutation.patch;
        patch = otherEdits;
      }
      applyJobPatch(nextJob, patch, { ...validation, scheduleValidationNowMs: now });
      if (options.sourceConversation) {
        nextJob.sourceConversation = options.sourceConversation;
      }
      if (options.executionAccount === "self") {
        assertCronOwnerAccountReplacementSupported(nextJob);
        preservingOwnAccount =
          cronJobUsesCurrentOwnerAccount(previousJob, options.operatorSource) &&
          !resolveCronExecutionChanges(previousJob, nextJob, defaultAgentId).executionChanged;
        if (!preservingOwnAccount) {
          replaceCronOwnerAccountAuthority(nextJob);
        }
      }
      if (
        options.executionAccount !== "self" &&
        nextJob.ownerProfileId !== previousJob.ownerProfileId &&
        !canRetainCronRecipientSource(previousJob, nextJob.ownerProfileId, nextJob)
      ) {
        clearCronOwnerAccountPins(nextJob);
      }
      if (options.bindSourceConversation) {
        assertCronBindApplies(previousJob, options.bindSourceConversation);
        nextJob.sourceConversation = { ...options.bindSourceConversation };
      }
      clearCronInferenceBinding(
        previousJob,
        nextJob,
        mutation.patch,
        defaultAgentId,
        options.inferenceBinding === null,
      );
      applyCronStreamSandboxTarget(nextJob, options.streamSandbox);
      prepareDelivery?.(previousJob, nextJob);
      if (options.operatorSource) {
        requestedExecutionRevision = resolveCronOperatorExecutionRevision(nextJob);
      }
      applyCronStreamOperatorSource({
        job: nextJob,
        previousJob,
        source: options.streamOperatorSource,
        patch: mutation.patch,
      });
      finalizeUpdatedJob({
        job: previousJob,
        nextJob,
        now,
        schedulingInputsRequested:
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
    const explicitlyMutatesToolsAllow =
      mutation.kind === "add"
        ? mutation.input.payload.toolsAllow !== undefined
        : mutation.patch.payload !== undefined &&
          Object.hasOwn(mutation.patch.payload, "toolsAllow");
    reconcileRuntimeAuthority({
      job: nextJob,
      previousJob,
      captured: options.captured,
      runtimeAuthority: options.runtimeAuthority,
      explicitlyMutatesToolsAllow,
      defaultAgentId,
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
    const previousAuthorityJob =
      previousJob && options.bindSourceConversation
        ? {
            ...previousJob,
            sourceConversation: nextJob.sourceConversation,
            ...(previousJob.runtimeAuthority && !nextJob.runtimeAuthority && !options.captured
              ? {
                  runtimeAuthority: undefined,
                  runtimeAuthorityRecoveryRequired: nextJob.runtimeAuthorityRecoveryRequired,
                }
              : {}),
          }
        : previousJob;
    reconcileCronChannelRequesterAuthority({
      job: nextJob,
      previousJob: previousAuthorityJob,
      toolsAllowProvenance: options.toolsAllowProvenance,
      reauthorize: mutation.kind === "add" || explicitlyMutatesToolsAllow,
      reauthorizeCallerOrigin: mutation.kind === "update" && explicitlyMutatesToolsAllow,
      defaultAgentId,
    });
    resolveCronJobEffectiveAgentId(nextJob, defaultAgentId);
    const changedOwner =
      previousJob !== undefined && nextJob.ownerProfileId !== previousJob.ownerProfileId;
    const sameRecipientGrant =
      changedOwner &&
      previousJob !== undefined &&
      canRetainCronRecipientSource(previousJob, nextJob.ownerProfileId, nextJob);
    const receivingOwnerSource =
      options.operatorSourceCaptured === true &&
      isCronReceivingOwnerSource(
        options.operatorSource,
        nextJob.ownerProfileId,
        nextJob,
        undefined,
        previousJob?.ownerTransferPending && !changedOwner ? snapshot.resolveProfileId : undefined,
      )
        ? options.operatorSource
        : undefined;
    if (
      changedOwner &&
      previousJob?.operatorSource &&
      options.executionAccount !== "self" &&
      !receivingOwnerSource &&
      !sameRecipientGrant &&
      cronPendingAssignmentChangesExecution(previousJob, nextJob, defaultAgentId)
    ) {
      retainCronOperatorSource({
        job: previousJob,
        currentExecutionRevision: resolveCronOperatorExecutionRevision(previousJob),
        executionChanged: true,
        fresh:
          options.operatorSourceCaptured === true &&
          options.operatorSourceExecutionRevision === requestedExecutionRevision
            ? options.operatorSource
            : undefined,
      });
    }
    if (previousJob?.ownerTransferPending && options.runtimeAuthority && !receivingOwnerSource) {
      throw new TypeError(
        "Accept the transfer from the new owner’s signed-in account before authorizing app tools.",
      );
    }
    if (options.executionAccount === "self") {
      reconcileCronOperatorSource({
        job: nextJob,
        ...(preservingOwnAccount ? { previousJob } : {}),
        captured: preservingOwnAccount
          ? previousJob?.operatorSource?.source
          : options.operatorSource,
        capturedFresh: true,
        directGatewayCapture: options.directGatewayCapture,
        requestedExecutionRevision,
        capturedExecutionRevision: options.operatorSourceExecutionRevision,
        defaultAgentId,
      });
      if (
        !isCronReceivingOwnerSource(nextJob.operatorSource?.source, nextJob.ownerProfileId, nextJob)
      ) {
        throw new TypeError(
          "The receiving account did not authorize this automation definition. Refresh the job and save its current settings.",
        );
      }
    } else if (!options.requireOwnerReauthorization && !changedOwner) {
      const acceptingPendingOwner =
        previousJob?.ownerTransferPending === true && receivingOwnerSource !== undefined;
      if (acceptingPendingOwner) {
        if (
          previousJob?.runtimeAuthority &&
          !options.runtimeAuthority &&
          !snapshot.runtimeAuthorityPending
        ) {
          throw new TypeError(
            "This automation needs its new owner's app authorization before it can transfer.",
          );
        }
        nextJob.ownerProfileId = receivingOwnerSource.snapshot.profileId;
        nextJob.useTransferredOwnerAccount = true;
      }
      reconcileCronOperatorSource({
        job: nextJob,
        previousJob:
          acceptingPendingOwner ||
          (previousJob?.openClawIdSuspension && options.reauthorizeOpenClawId)
            ? undefined
            : previousAuthorityJob,
        captured: options.operatorSource,
        operatorSourceCaller: options.operatorSourceCaller,
        openClawIdEnabled: snapshot.openClawIdEnabled,
        capturedFresh: mutation.kind === "add" || options.operatorSourceCaptured === true,
        directGatewayCapture: options.directGatewayCapture,
        requestedExecutionRevision,
        ownerDeviceAction: options.ownerDeviceAction,
        renewSignIn: options.renewSignIn,
        resolveProfileId: snapshot.resolveProfileId,
        capturedExecutionRevision:
          mutation.kind === "add"
            ? resolveCronOperatorExecutionRevision(nextJob)
            : options.operatorSourceExecutionRevision,
        defaultAgentId,
      });
      if (acceptingPendingOwner) {
        if (
          !isCronReceivingOwnerSource(
            nextJob.operatorSource?.source,
            nextJob.ownerProfileId,
            nextJob,
          )
        ) {
          throw new TypeError(
            "The receiving account did not authorize this automation definition. Refresh the job and accept its current settings.",
          );
        }
        delete nextJob.ownerTransferPending;
      }
    }
    if (
      previousJob?.openClawIdSuspension &&
      (!nextJob.operatorSource ||
        !isDeepStrictEqual(nextJob.operatorSource.source, options.operatorSource) ||
        matchesOpenClawIdJob(nextJob, previousJob.openClawIdSuspension) !== false)
    ) {
      throw new TypeError(
        "Reauthorize this automation with a new source after the OpenClaw ID reset.",
      );
    }
    if (changedOwner) {
      delete nextJob.pendingOwnerProfileId;
    }
    if (
      options.executionAccount !== "self" &&
      (options.requireOwnerReauthorization || (changedOwner && !sameRecipientGrant))
    ) {
      const hasAppAuthority = Boolean(
        previousJob?.runtimeAuthority || previousJob?.runtimeAuthorityRecoveryRequired,
      );
      retireTransferredCronAuthority(nextJob);
      if (options.requireOwnerReauthorization) {
        nextJob.enabled = false;
        delete nextJob.state.nextRunAtMs;
      }
      if (changedOwner) {
        delete nextJob.pendingOwnerProfileId;
        delete nextJob.streamOperatorSource;
        delete nextJob.systemEventAccount;
        const recipient = options.operatorSource;
        if (!options.requireOwnerReauthorization && receivingOwnerSource) {
          if (hasAppAuthority && previousJob?.runtimeAuthority) {
            throw new TypeError(
              "This automation needs its new owner's app authorization before it can transfer.",
            );
          }
          if (!hasAppAuthority) {
            delete nextJob.runtimeAuthorityRecoveryRequired;
          }
          nextJob.useTransferredOwnerAccount = true;
          reconcileCronOperatorSource({
            job: nextJob,
            captured: recipient,
            directGatewayCapture: options.directGatewayCapture,
            capturedExecutionRevision: options.operatorSourceExecutionRevision,
            requestedExecutionRevision,
            defaultAgentId,
          });
          if (
            !isCronReceivingOwnerSource(
              nextJob.operatorSource?.source,
              nextJob.ownerProfileId,
              nextJob,
            )
          ) {
            throw new TypeError(
              "The receiving account did not authorize this automation definition. Refresh the job and accept its current settings.",
            );
          }
          delete nextJob.ownerTransferPending;
        } else if (nextJob.enabled) {
          if (previousJob?.enabled) {
            throw new TypeError(
              "The receiving account could not be authorized. The current owner and schedule have not changed.",
            );
          }
          nextJob.enabled = false;
          delete nextJob.state.nextRunAtMs;
        }
      }
    }
    if (nextJob.enabled && nextJob.ownerTransferPending) {
      const refusal = resolveCronOwnerTransferRecoveryError(nextJob);
      if (refusal) {
        throw new TypeError(refusal);
      }
    }
    if (
      nextJob.schedule.kind === "stream" &&
      !nextJob.streamSandbox &&
      !nextJob.streamOperatorSource &&
      !(changedOwner && !nextJob.enabled && nextJob.ownerTransferPending) &&
      previousJob?.operatorSource?.source.snapshot.openclawIdPrincipal &&
      !nextJob.operatorSource?.source.snapshot.openclawIdPrincipal
    ) {
      throw new TypeError(
        "Re-enable this stream from an authenticated turn before editing its source.",
      );
    }
    if (
      previousAuthorityJob &&
      !changedOwner &&
      !previousAuthorityJob.operatorSource &&
      !nextJob.operatorSource &&
      !nextJob.ownerTransferPending &&
      !nextJob.requiresOperatorSource
    ) {
      const requester = resolveScheduledRequester(nextJob);
      if (
        (requester.kind === "profile" &&
          (resolveCronExecutionChanges(previousAuthorityJob, nextJob, defaultAgentId)
            .executionChanged ||
            (!previousAuthorityJob.enabled &&
              nextJob.enabled &&
              nextJob.payload.kind === "agentTurn"))) ||
        (requester.kind === "channel" &&
          requester.profileId &&
          !isDeepStrictEqual(
            requester.requester,
            resolveCronAuthenticatedChannelRequester(previousAuthorityJob),
          ))
      ) {
        throw new AutomationEditError("requester");
      }
    }
    reconcileCronRuntimeRequesterAuthority({
      job: nextJob,
      previousJob,
      captured: options.captured,
      resolveProfileId: snapshot.resolveProfileId,
    });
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

import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { AgentDeletionCommitUncertainError } from "../../agents/agent-lifecycle-registry.js";
import { sameScheduleLineage } from "../../gateway/openclaw-id/schedule-lineage.js";
import { scheduleLineageSchema } from "../../gateway/openclaw-id/tunnel-principal-schema.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import {
  type CronActiveJobMarker,
  noteActiveCronJobRemoval,
  onCronJobInactive,
  requestActiveCronJobCancellation,
} from "../active-jobs.js";
import { resolveCronJobEffectiveAgentId, tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import {
  CronJobConfigRevisionConflictError,
  resolveCronJobConfigRevision,
} from "../config-revision.js";
import { resolveCronDeliveryDefaultsScope } from "../delivery-defaults.js";
import {
  resolveCronDeliveryAccountRoute,
  resolveCronDeliveryPlan,
  usesLastCronChannel,
  withKnownLastChannel,
} from "../delivery-plan.js";
import { normalizeCronRunJobId } from "../run-history.js";
import { removeCronJobBaseSession } from "../session-reaper.js";
import { resolveCronDeliverySessionKey } from "../session-target.js";
import { cronSourceIdentity } from "../source-schedule.js";
import { removeStaleCronJobFamilyRowsByKey } from "../store.js";
import type { CronJobMutation } from "../store/job-mutations.types.js";
import { CronJobsStoreChangedError } from "../store/save-error.js";
import { systemOwnedDeclarationKeyNamespace } from "../system-owned-declaration.js";
import type { CronJobCreate, CronJobPatch, CronStoredJob } from "../types.js";
import { clearRetargetedCronDeliveryAccount } from "./delivery-merge.js";
import {
  applyFailureReportSnapshot,
  prepareDeclaredFailureAlert,
  resolveFailureReportSnapshotPlan,
  retargetFailureDelivery,
} from "./failure-alerts.js";
import { type CronJobWrite, runCronJobMutation } from "./job-write.js";
import { declarativeFields, replaysFailureDelivery } from "./jobs-declarative.js";
import { persistUpdatedJob } from "./jobs-mutation-persistence.js";
import { findJobOrThrow } from "./jobs-scheduling.js";
import {
  consumeRuntimeAuthorityMutationOptions,
  reconcileRuntimeAuthority,
} from "./jobs-tool-policy.js";
import {
  cronPatchTouchesDeliveryResolution,
  resolveConfiguredChannelsForValidation,
} from "./jobs-validation.js";
import { applyDeclarativeJobSpec, applyJobPatch } from "./jobs.js";
import {
  getPendingCronSessionCleanup,
  locked,
  registerPendingCronSessionCleanup,
} from "./locked.js";
import { normalizeOptionalAgentId } from "./normalize.js";
import type { OpenClawIdScheduleLineage } from "./openclaw-id-impact.js";
import { resolveCurrentDefaultAgentId } from "./ops-shared.js";
import { refreshCronScheduler } from "./scheduler-actor.js";
import { captureCronSchedulerSnapshot } from "./scheduler-config.js";
import type {
  CronAddOptions,
  CronAddResult,
  CronRemoveOptions,
  CronServiceState,
  CronUpdateOptions,
  CronUpdatePrecondition,
} from "./state.js";
import { discardCommittedJobNotices, emit, prepareCronServiceStore } from "./state.js";
import {
  captureCronJobMutationSource,
  captureCronServiceMutationSource,
  ensureLoaded,
  ensureLoadedForOperation,
  persistCronJobMutation,
  warnIfDisabled,
} from "./store.js";

const RETRY_ADD_AFTER_SESSION_CLEANUP = new Error("retry add after session cleanup");

export async function suspendOpenClawIdJobs(
  state: CronServiceState,
  input: OpenClawIdScheduleLineage,
  assertCurrent: () => void,
) {
  const lineage = scheduleLineageSchema.parse(input);
  assertCurrent();
  const { stopWorkStartedBy } = await import("../../gateway/chat-abort-stop-work.js");
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronServiceMutationSource(state);
  const result = { enabled: 0, disabled: 0, stopRequested: 0 };
  const jobs = await locked(state, async () => {
    const check = () => {
      if (state.stopped) {
        throw new Error("The automation scheduler has stopped.");
      }
      assertCurrent();
    };
    check();
    source.assertCurrent();
    const affected: CronStoredJob[] = [];
    await persistCronJobMutation({
      state,
      source,
      method: "cron.update",
      assertCurrent: check,
      jobMutation: { kind: "suspend-openclaw-id", lineage },
      jobMutationSnapshot: {
        nowMs: state.deps.nowMs(),
        scheduler: captureCronSchedulerSnapshot(state),
      },
      afterCommit() {
        for (const job of state.store!.jobs) {
          const suspended = job.openClawIdSuspension;
          if (!suspended || !sameScheduleLineage(suspended, lineage)) {
            continue;
          }
          affected.push(job);
          result[suspended.wasEnabled ? "enabled" : "disabled"]++;
        }
        result.stopRequested = stopWorkStartedBy({
          stateIdentityKey: source.context.admission.identity.key,
          storeKey: source.storeKey,
          scheduledJobs: affected,
          reason: "OpenClaw ID reset.",
        }).stopRequested;
      },
      afterPublish() {
        for (const job of affected) {
          emit(state, { jobId: job.id, action: "updated", job });
        }
        refreshCronScheduler(state);
      },
    });
    return affected;
  });
  await Promise.all(
    jobs.map(async (job) => {
      await state.deps.stopSuspendedWatcher?.(job);
      await discardCommittedJobNotices(state, job.id);
    }),
  );
  return result;
}

export async function quiesceJobs(
  state: CronServiceState,
  jobs: readonly { id: string; revision: string }[],
  commitGuard: (cancel: () => void) => void | Promise<void>,
): Promise<void> {
  await locked(state, async () => {
    await ensureLoadedForOperation(state);
    for (const expected of jobs) {
      const job = state.store?.jobs.find((candidate) => candidate.id === expected.id);
      if (!job || resolveCronJobConfigRevision(job) !== expected.revision) {
        throw new Error(`Cron job ${expected.id} changed before cancellation.`);
      }
    }
    let cancelled = false;
    const cancel = () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      for (const job of jobs) {
        requestActiveCronJobCancellation(job.id, "Template agent removal.");
      }
    };
    await commitGuard(cancel);
    cancel();
  });
}

export async function add(
  state: CronServiceState,
  input: CronJobCreate,
  opts?: CronAddOptions,
): Promise<CronAddResult> {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  let pendingSessionCleanup: Promise<void> | undefined;
  return await runCronJobMutation<CronAddResult>(state, async () => {
    source.assertCurrent();
    warnIfDisabled(state, "add");
    const declarationKey = normalizeOptionalString(input.declarationKey);
    const systemOwnedDeclarationNamespace = systemOwnedDeclarationKeyNamespace(declarationKey);
    if (systemOwnedDeclarationNamespace && opts?.systemOwned !== true) {
      throw new Error(
        `cron declarationKey namespace "${systemOwnedDeclarationNamespace}" is system-owned; jobs cannot be created with it`,
      );
    }
    await ensureLoadedForOperation(state);
    const agentId = resolveCronJobEffectiveAgentId(input, resolveCurrentDefaultAgentId(state));
    const normalizedId = normalizeOptionalString(input.id);
    if (input.id !== undefined && !normalizedId) {
      throw new Error("cron job id must not be blank");
    }
    if (normalizedId) {
      normalizeCronRunJobId(normalizedId);
      pendingSessionCleanup = getPendingCronSessionCleanup(state, normalizedId);
      if (pendingSessionCleanup) {
        throw RETRY_ADD_AFTER_SESSION_CLEANUP;
      }
    }
    const normalizedInput = normalizedId ? { ...input, id: normalizedId } : input;
    const configuredChannels = await resolveConfiguredChannelsForValidation(state);
    source.assertCurrent();
    const matchingJobIds = opts?.matchesExisting
      ? (state.store?.jobs.filter(opts.matchesExisting).map((job) => job.id) ?? [])
      : undefined;
    const matches =
      declarationKey && !opts?.keepDeclarationFor
        ? state.store?.jobs.filter(
            (job) =>
              job.declarationKey === declarationKey &&
              (!matchingJobIds || matchingJobIds.includes(job.id)),
          )
        : undefined;
    const declared = matches?.length === 1 ? matches[0] : undefined;
    const hasAlertAccount = [declared?.failureAlert, normalizedInput.failureAlert].some(
      (alert) => alert && alert.accountId,
    );
    const needsDeliveryRead =
      declared &&
      (hasAlertAccount || normalizedInput.delivery?.failureDestination?.mode === "announce") &&
      !isDeepStrictEqual(declared.delivery, normalizedInput.delivery) &&
      !replaysFailureDelivery(declared, normalizedInput.delivery);
    if (needsDeliveryRead) {
      try {
        opts?.checkDeclarationMatch?.(declared);
      } catch (error) {
        opts?.onPlanRejected?.();
        throw error;
      }
    }
    const mutation: CronJobMutation = {
      kind: "add",
      createdAtMs: opts?.streamExecApproval?.createdAtMs,
      input: { ...normalizedInput, id: normalizedId ?? crypto.randomUUID() },
      matchingJobIds,
      options: {
        pluginCommand: opts?.pluginCommand,
        pluginCommandSourceDigest: opts?.pluginCommandSourceDigest,
        streamSandbox: opts?.streamSandbox,
        enabledExplicit: opts?.enabledExplicit,
        keepDeclarationFor: opts?.keepDeclarationFor,
        systemOwned: opts?.systemOwned,
        createdActor: opts?.createdActor,
        sourceConversation: opts?.sourceConversation,
        saver: opts?.saver,
        skillLibrarySelections: opts?.skillLibrarySelections,
        scheduledToolPolicy: opts?.scheduledToolPolicy,
        toolsAllowProvenance: opts?.toolsAllowProvenance,
        toolsAllowExecTarget: opts?.toolsAllowExecTarget,
        captured: false,
      },
    };
    return {
      source,
      mutation,
      configuredChannels,
      deliveryChannel: opts?.deliveryChannel,
      deliveryRead: needsDeliveryRead
        ? prepareFailureReportRead(
            state,
            declared,
            { delivery: normalizedInput.delivery },
            () => {
              const next = structuredClone(declared);
              applyDeclarativeJobSpec(next, normalizedInput, {
                defaultAgentId: resolveCurrentDefaultAgentId(state),
                cronConfig: state.deps.cronConfig,
                nowMs: state.deps.nowMs(),
                enabledExplicit: opts?.enabledExplicit === true,
                scheduledToolPolicy: opts?.scheduledToolPolicy,
                toolsAllowProvenance: opts?.toolsAllowProvenance,
                toolsAllowExecTarget: opts?.toolsAllowExecTarget,
              });
              Object.assign(next, prepareDeclaredFailureAlert(state, declared, next));
              return next;
            },
            normalizedInput,
          )
        : undefined,
      prepareDelivery(
        storedJob,
        nextJob,
        { lastChannel, failureDestination, failureDeliveryIntent },
      ) {
        const previousJob = withKnownLastChannel(storedJob, nextJob, lastChannel);
        mutation.options.declaredAlert = prepareDeclaredFailureAlert(state, previousJob, nextJob);
        if (failureDestination && nextJob.delivery) {
          mutation.options.declaredAlert = {
            ...mutation.options.declaredAlert,
            delivery: { ...nextJob.delivery, failureDestination },
            ...(failureDeliveryIntent ? { failureDeliveryIntent } : {}),
          };
        }
      },
      validateJob: opts?.validateJob,
      checkDeclarationMatch: opts?.checkDeclarationMatch,
      onPlanRejected: opts?.onPlanRejected,
      async commit(plan, mutationSnapshot) {
        if (!plan.job) {
          throw new Error("Cron add produced no job");
        }
        const job = plan.job;
        const existing = plan.previous.jobs.find((entry) => entry.id === job.id);
        if (existing && opts?.keepDeclarationFor) {
          source.assertCurrent();
          opts.commitGuard?.();
          return { ...existing, created: false, updated: false, job: existing };
        }
        const captured = consumeRuntimeAuthorityMutationOptions(opts);
        Object.assign(mutation.options, captured);
        if (!existing?.pluginCommand) {
          reconcileRuntimeAuthority({
            job,
            ...captured,
            explicitlyMutatesToolsAllow: normalizedInput.payload.toolsAllow !== undefined,
          });
        }
        plan.updated =
          existing !== undefined &&
          !isDeepStrictEqual(
            declarativeFields(existing, opts?.enabledExplicit === true),
            declarativeFields(job, opts?.enabledExplicit === true),
          );
        if (existing && plan.updated) {
          const committedJob = await persistUpdatedJob({
            state,
            source,
            previousJob: existing,
            nextJob: job,
            commitGuard: opts?.commitGuard,
            streamAuthority: opts,
            agentId,
            mutationMethod: "cron.add",
            jobMutation: mutation,
            jobMutationSnapshot: mutationSnapshot,
          });
          return { ...committedJob, created: false, updated: true, job: committedJob };
        }
        await persistCronJobMutation({
          state,
          source,
          method: "cron.add",
          assertCurrent: opts?.commitGuard,
          streamAuthority: opts,
          agentId,
          expectedJob: existing
            ? {
                id: existing.id,
                configRevision: resolveCronJobConfigRevision(existing),
                failureDeliveryIntent: existing.failureDeliveryIntent,
              }
            : undefined,
          jobMutation: mutation,
          jobMutationSnapshot: mutationSnapshot,
          suppressScheduledJobId: job.id,
          afterPublish: () => {
            if (!plan.created) {
              return;
            }
            const committedJob = findJobOrThrow(state, job.id);
            state.deps.log.info(
              {
                jobId: job.id,
                jobName: committedJob.name,
                nextRunAtMs: committedJob.state.nextRunAtMs,
                cronEnabled: state.deps.cronEnabled,
              },
              "cron: job added",
            );
            emit(state, {
              jobId: job.id,
              action: "added",
              job: committedJob,
              nextRunAtMs: committedJob.state.nextRunAtMs,
            });
          },
        });
        const committedJob = findJobOrThrow(state, job.id);
        return declarationKey
          ? {
              ...committedJob,
              created: plan.created === true,
              ...(existing ? { updated: false } : {}),
              job: committedJob,
            }
          : committedJob;
      },
    };
  }).catch(async (error: unknown) => {
    if (error !== RETRY_ADD_AFTER_SESSION_CLEANUP || !pendingSessionCleanup) {
      throw error;
    }
    await pendingSessionCleanup;
    source.assertCurrent();
    return await add(state, input, opts);
  });
}

export async function removeStaleJobFamily(
  state: CronServiceState,
  family: { declarationKey: string; name: string; ownerPluginTag: string },
  opts?: { commitGuard?: () => void },
): Promise<number> {
  return await locked(state, async () => {
    await ensureLoadedForOperation(state);
    return await removeStaleCronJobFamilyRowsByKey(state.deps.storeKey, family, opts);
  });
}

function prepareLastCronChannel(
  state: CronServiceState,
  job: CronStoredJob,
  patch: CronJobPatch,
  session: Parameters<typeof resolveCronDeliverySessionKey>[0] = job,
) {
  const defaultAgentId = state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId;
  const defaults = resolveCronDeliveryDefaultsScope(state.deps.cronConfig, job, defaultAgentId);
  if (
    !patch.delivery ||
    !usesLastCronChannel(job) ||
    resolveCronDeliveryPlan(job, defaults).channel !== "last"
  ) {
    return undefined;
  }
  const route = {
    agentId: tryResolveCronJobEffectiveAgentId(job, defaultAgentId),
    sessionKey: resolveCronDeliverySessionKey(session),
  };
  return {
    job,
    async read() {
      try {
        return (await state.deps.resolveOriginDeliveryContext?.(route))?.channel;
      } catch {
        return undefined;
      }
    },
  };
}

export async function resolveLastCronChannel(
  state: CronServiceState,
  job: CronStoredJob,
  patch: CronJobPatch,
): Promise<string | undefined> {
  return await prepareLastCronChannel(state, job, patch)?.read();
}

function prepareFailureReportRead(
  state: CronServiceState,
  job: CronStoredJob,
  patch: CronJobPatch,
  nextJob: () => CronStoredJob,
  declaration?: CronJobCreate,
) {
  const session = declaration
    ? { sessionTarget: job.sessionTarget, sessionKey: job.sessionKey }
    : job;
  const last = prepareLastCronChannel(state, job, patch, session);
  if (patch.delivery?.failureDestination?.mode !== "announce") {
    return last;
  }
  return {
    job,
    async read() {
      const lastChannel = await last?.read();
      const next = nextJob();
      const previous = withKnownLastChannel(job, next, lastChannel);
      if (patch.delivery) {
        clearRetargetedCronDeliveryAccount(
          next.delivery,
          patch.delivery,
          resolveCronDeliveryAccountRoute(previous),
          resolveCronDeliveryAccountRoute(next),
        );
      }
      retargetFailureDelivery(state, previous, next, patch);
      const plan = resolveFailureReportSnapshotPlan(
        state,
        declaration ? undefined : previous,
        next,
        patch,
      );
      if (plan) {
        const report = await state.deps.resolveReportDestination?.(next, plan);
        if (report === undefined) {
          throw new TypeError("cron failure destination requires a resolved report destination");
        }
        applyFailureReportSnapshot(next, report, declaration?.delivery);
      }
      return {
        lastChannel,
        failureDestination: next.delivery?.failureDestination,
        failureDeliveryIntent: next.failureDeliveryIntent,
      };
    },
  };
}

async function prepareUpdate(params: {
  state: CronServiceState;
  source: ReturnType<typeof captureCronJobMutationSource>;
  id: string;
  patch: CronJobPatch;
  precondition?: CronUpdatePrecondition;
  opts?: CronUpdateOptions;
}): Promise<CronJobWrite<CronStoredJob & { warning?: string }>> {
  const { state, source, id, patch, precondition, opts } = params;
  source.assertCurrent();
  warnIfDisabled(state, "update");
  await ensureLoadedForOperation(state);
  const job = findJobOrThrow(state, id);
  const now = state.deps.nowMs();
  const configuredChannels = cronPatchTouchesDeliveryResolution(patch)
    ? await resolveConfiguredChannelsForValidation(state)
    : undefined;
  const validation = await precondition?.(structuredClone(job), now);
  source.assertCurrent();
  const mutation: CronJobMutation = {
    kind: "update",
    id,
    patch,
    options: {
      streamSandbox: opts?.streamSandbox,
      saver: opts?.saver,
      sourceConversation: opts?.sourceConversation,
      inferenceBinding: opts?.inferenceBinding,
      scheduledToolPolicy: opts?.scheduledToolPolicy,
      toolsAllowProvenance: opts?.toolsAllowProvenance,
      toolsAllowExecTarget: opts?.toolsAllowExecTarget,
      bindSourceConversation: opts?.bindSourceConversation,
      watchedCommandExited: opts?.watchedCommandExited,
      retireTemporary: opts?.retireTemporary,
      expectedOfferedOwner: opts?.expectedOfferedOwner,
      reauthorizeOpenClawId: opts?.reauthorizeOpenClawId,
      adoptPersonalOwner: opts?.adoptPersonalOwner,
      captured: false,
    },
  };
  return {
    source,
    mutation,
    nowMs: now,
    configuredChannels,
    deliveryRead: validation
      ? { job, read: validation.readDelivery }
      : prepareFailureReportRead(state, job, patch, () => {
          const next = structuredClone(job);
          if (opts?.adoptPersonalOwner) {
            next.owner = opts.adoptPersonalOwner;
          }
          if (opts?.sourceConversation) {
            next.sourceConversation = opts.sourceConversation;
          }
          applyJobPatch(next, patch, {
            cronConfig: state.deps.cronConfig,
            defaultAgentId: resolveCurrentDefaultAgentId(state),
            scheduledToolPolicy: opts?.scheduledToolPolicy,
            toolsAllowExecTarget: opts?.toolsAllowExecTarget,
            toolsAllowProvenance: opts?.toolsAllowProvenance,
          });
          return next;
        }),
    prepareDelivery(
      storedJob,
      nextJob,
      { lastChannel, failureDestination, failureDeliveryIntent },
    ) {
      const previousJob = withKnownLastChannel(storedJob, nextJob, lastChannel);
      if (
        patch.delivery &&
        nextJob.delivery?.accountId &&
        clearRetargetedCronDeliveryAccount(
          nextJob.delivery,
          patch.delivery,
          resolveCronDeliveryAccountRoute(previousJob),
          resolveCronDeliveryAccountRoute(nextJob),
        )
      ) {
        mutation.patch = { ...mutation.patch, delivery: { ...patch.delivery, accountId: null } };
      }
      mutation.patch = retargetFailureDelivery(state, previousJob, nextJob, mutation.patch);
      if (failureDestination && nextJob.delivery) {
        nextJob.delivery.failureDestination = failureDestination;
      }
      if (
        failureDestination ||
        patch.delivery?.failureDestination ||
        (patch.failureAlert && patch.failureAlert.mode === "announce") ||
        "agentId" in patch ||
        "sessionKey" in patch
      ) {
        mutation.options.preparedFailureDestination = nextJob.delivery?.failureDestination;
        if (failureDeliveryIntent && failureDeliveryIntent !== storedJob.failureDeliveryIntent) {
          mutation.options.failureDeliveryIntent = failureDeliveryIntent;
        }
      }
    },
    async commit(plan, mutationSnapshot) {
      const nextJob = plan.job;
      const previousJob = plan.previous.jobs.find((entry) => entry.id === id);
      if (!nextJob || !previousJob) {
        throw new Error(`unknown cron job id: ${id}`);
      }
      let preconditionJob = precondition ? job : undefined;
      if (validation) {
        const current = previousJob.state;
        const sameRun =
          current.runningReceiptId === job.state.runningReceiptId &&
          current.runningAtMs === job.state.runningAtMs;
        const idle = current.runningReceiptId === undefined && current.runningAtMs === undefined;
        const reviewed =
          patch.state === undefined &&
          (sameRun || idle) &&
          cronSourceIdentity(job) === cronSourceIdentity(previousJob)
            ? { ...job, state: current, updatedAtMs: previousJob.updatedAtMs }
            : job;
        if (!isDeepStrictEqual(reviewed, previousJob)) {
          throw new CronJobsStoreChangedError(source.storeKey);
        }
        preconditionJob = previousJob;
      }
      const captured = consumeRuntimeAuthorityMutationOptions(opts);
      Object.assign(mutation.options, captured);
      if (!previousJob.pluginCommand) {
        reconcileRuntimeAuthority({
          job: nextJob,
          ...captured,
          explicitlyMutatesToolsAllow:
            patch.payload !== undefined && Object.hasOwn(patch.payload, "toolsAllow"),
        });
      }
      source.assertCurrent();
      const committedJob = await persistUpdatedJob({
        state,
        previousJob,
        nextJob,
        editorProfileId: opts?.editorProfileId,
        source,
        commitGuard: opts?.commitGuard,
        streamAuthority: opts,
        agentId:
          patch.agentId !== undefined
            ? resolveCronJobEffectiveAgentId(nextJob, resolveCurrentDefaultAgentId(state))
            : undefined,
        preconditionJob,
        mutationMethod: "cron.update",
        jobMutation: mutation,
        jobMutationSnapshot: mutationSnapshot,
      });
      const warning = await state.deps.deferredNoticeWarning?.(previousJob, committedJob);
      return warning ? { ...committedJob, warning } : committedJob;
    },
  };
}

export async function update(
  state: CronServiceState,
  id: string,
  patch: CronJobPatch,
  opts?: CronUpdateOptions,
) {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  return await runCronJobMutation(state, () => prepareUpdate({ state, source, id, patch, opts }));
}

export async function updateWithPrecondition(
  state: CronServiceState,
  id: string,
  patch: CronJobPatch,
  precondition: CronUpdatePrecondition,
  opts?: CronUpdateOptions,
) {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  return await runCronJobMutation(state, () =>
    prepareUpdate({ state, source, id, patch, precondition, opts }),
  );
}

export async function remove(state: CronServiceState, id: string, opts?: CronRemoveOptions) {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  let sessionCleanup:
    | {
        activeMarker: CronActiveJobMarker | undefined;
        agentId: string;
        sessionStorePath: string;
        finish: () => void;
        release: () => void;
      }
    | undefined;
  const outcome = await locked(state, async () => {
    source.assertCurrent();
    warnIfDisabled(state, "remove");
    await ensureLoadedForOperation(state);
    if (!state.store) {
      return { ok: false, removed: false } as const;
    }
    const removedJob = state.store.jobs.find((j) => j.id === id);
    if (!removedJob) {
      return { ok: true, removed: false } as const;
    }
    if (opts?.expectedConfigRevision !== undefined) {
      const actualConfigRevision = resolveCronJobConfigRevision(removedJob);
      if (actualConfigRevision !== opts.expectedConfigRevision) {
        throw new CronJobConfigRevisionConflictError(
          opts.expectedConfigRevision,
          actualConfigRevision,
        );
      }
    }
    source.assertCurrent();
    opts?.commitGuard?.();

    const agentId = resolveCronJobEffectiveAgentId(removedJob, resolveCurrentDefaultAgentId(state));
    const sessionStorePath =
      state.deps.resolveSessionStorePath?.(agentId) ?? state.deps.sessionStorePath;
    let activeRunCancellationRequested = false;
    await persistCronJobMutation({
      state,
      source,
      method: "cron.remove",
      assertCurrent: opts?.commitGuard,
      ...(opts?.expectedConfigRevision !== undefined
        ? { expectedJob: { id, configRevision: opts.expectedConfigRevision } }
        : {}),
      jobMutation: { kind: "remove", ids: [id], systemOwned: opts?.systemOwned },
      jobMutationSnapshot: {
        nowMs: state.deps.nowMs(),
        scheduler: captureCronSchedulerSnapshot(state),
      },
      suppressScheduledJobId: id,
      afterCommit: () => {
        noteActiveCronJobRemoval(id, opts?.commitGuard, (activeMarker) => {
          activeRunCancellationRequested = activeMarker?.cancellation?.kind === "requested";
          if (
            sessionStorePath &&
            (removedJob.sessionTarget === "isolated" || removedJob.sessionTarget === "current")
          ) {
            let finish!: () => void;
            const done = new Promise<void>((resolve) => {
              finish = resolve;
            });
            const release = registerPendingCronSessionCleanup(state, id, done, agentId);
            sessionCleanup = {
              activeMarker,
              agentId,
              sessionStorePath,
              finish,
              release,
            };
          }
        });
      },
      afterPublish: () => {
        emit(state, { jobId: id, action: "removed", job: removedJob });
      },
    });
    return {
      ok: true,
      removed: true,
      ...(activeRunCancellationRequested ? { activeRunCancellationRequested: true as const } : {}),
    } as const;
  }).then(
    (value) => ({ ok: true, value }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );
  if (!sessionCleanup) {
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.value;
  }
  const { activeMarker, agentId, sessionStorePath, finish, release } = sessionCleanup;
  const cleanup = async () => {
    try {
      const shouldRemove = await locked(state, async () => {
        await ensureLoaded(state);
        return !state.store?.jobs.some((job) => job.id === id);
      });
      if (shouldRemove) {
        await removeCronJobBaseSession({
          agentId,
          jobId: id,
          sessionStorePath,
        });
      }
      return undefined;
    } catch (error) {
      const message = `Cron job ${id} was removed, but session cleanup failed: ${String(error)}. Stop leftover commands in Processes or on the Gateway computer, then use openclaw sessions list --json and openclaw sessions delete if its chat remains.`;
      state.deps.log.warn({ jobId: id, err: message }, "cron: session cleanup failed");
      return message;
    } finally {
      release();
      finish();
    }
  };
  if (activeMarker) {
    onCronJobInactive(activeMarker, () => void trackAsyncWork(cleanup));
    if (!outcome.ok) {
      throw outcome.error;
    }
    return { ...outcome.value, sessionCleanup: "pending" as const };
  }
  const cleanupError = await cleanup();
  if (!outcome.ok) {
    throw outcome.error;
  }
  if (cleanupError) {
    throw new Error(cleanupError);
  }
  return outcome.value;
}

export async function removeAgentJobsTransactional<T>(
  state: CronServiceState,
  agentId: string,
  commit: () => Promise<T>,
): Promise<T> {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronServiceMutationSource(state);
  return await locked(state, async () => {
    source.assertCurrent();
    warnIfDisabled(state, "remove agent jobs");
    await ensureLoadedForOperation(state);
    source.assertCurrent();
    const id = normalizeOptionalAgentId(agentId);
    if (!id || !state.store) {
      return await commit();
    }
    const defaultAgentId = resolveCurrentDefaultAgentId(state);
    const removedJobs = state.store.jobs.filter(
      (job) => tryResolveCronJobEffectiveAgentId(job, defaultAgentId) === id,
    );
    if (removedJobs.length === 0) {
      return await commit();
    }
    let roster: { value: T } | { error: AgentDeletionCommitUncertainError };
    try {
      roster = { value: await commit() };
    } catch (error) {
      if (!(error instanceof AgentDeletionCommitUncertainError)) {
        throw error;
      }
      roster = { error };
    }
    const removedJobIds = new Set(removedJobs.map((job) => job.id));
    try {
      await persistCronJobMutation({
        state,
        source,
        method: "cron.remove",
        jobMutation: { kind: "remove", ids: [...removedJobIds], systemOwned: true },
        jobMutationSnapshot: {
          nowMs: state.deps.nowMs(),
          scheduler: captureCronSchedulerSnapshot(state),
        },
        afterCommit() {
          for (const job of removedJobs) {
            noteActiveCronJobRemoval(job.id);
          }
        },
        afterPublish() {
          for (const job of removedJobs) {
            emit(state, { jobId: job.id, action: "removed", job });
          }
        },
      });
    } catch (error) {
      if ("error" in roster) {
        throw new AgentDeletionCommitUncertainError(
          new AggregateError(
            [roster.error, error],
            "Cron cleanup failed after an uncertain agent roster commit",
            { cause: roster.error },
          ),
        );
      }
      throw new Error("Agent roster committed, but cron cleanup did not complete.", {
        cause: error,
      });
    }
    if ("error" in roster) {
      throw roster.error;
    }
    return roster.value;
  });
}

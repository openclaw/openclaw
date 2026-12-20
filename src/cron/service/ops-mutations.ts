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
import { removeStaleCronJobFamilyRowsByKey } from "../store.js";
import type { CronJobMutation } from "../store/job-mutations.types.js";
import { systemOwnedDeclarationKeyNamespace } from "../system-owned-declaration.js";
import type { CronJobCreate, CronJobPatch, CronStoredJob } from "../types.js";
import { clearRetargetedCronDeliveryAccount } from "./delivery-merge.js";
import { clearMovedFailureAlertAccount, retargetFailureDelivery } from "./failure-alerts.js";
import { declarativeFields } from "./jobs-declarative.js";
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
import {
  getPendingCronSessionCleanup,
  locked,
  registerPendingCronSessionCleanup,
} from "./locked.js";
import { normalizeOptionalAgentId } from "./normalize.js";
import { admitCronOccurrence, resolvePausedOccurrence } from "./occurrence-admission.js";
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
  prepareCronJobMutation,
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
        scheduler: await captureCronSchedulerSnapshot(state),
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

async function commitWatchChange<T>(
  state: CronServiceState,
  job: CronStoredJob,
  previous: CronStoredJob | undefined,
  mutation: Extract<CronJobMutation, { kind: "add" | "update" }>,
  source: ReturnType<typeof captureCronJobMutationSource>,
  options: Pick<CronAddOptions, "commitGuard" | "onPlanRejected"> | undefined,
  commit: () => Promise<T>,
) {
  const trigger = job.trigger;
  if (
    (!trigger && (job.schedule.kind !== "event" || !state.deps.validateEventWatch)) ||
    !job.enabled ||
    !job.sourceConversation?.watchSchedulerId ||
    job.schedule.kind === "stream" ||
    (previous &&
      previous.trigger?.script === trigger?.script &&
      (trigger || isDeepStrictEqual(previous.schedule, job.schedule)) &&
      previous.sourceConversation?.watchSchedulerId &&
      previous.enabled === job.enabled &&
      previous.agentId === job.agentId &&
      isDeepStrictEqual(previous.payload.toolsAllow, job.payload.toolsAllow))
  ) {
    return await commit();
  }
  const previousRevision = previous && resolveCronJobConfigRevision(previous);
  return async () => {
    const assertProposedJobCurrent = () => {
      source.assertCurrent();
      options?.commitGuard?.();
      const current = state.store?.jobs.find((entry) => entry.id === job.id);
      if ((current && resolveCronJobConfigRevision(current)) !== previousRevision) {
        throw new TypeError(
          "The watch changed while checking its source. Review the watch and try again.",
        );
      }
    };
    try {
      assertProposedJobCurrent();
      if (!trigger) {
        await state.deps.validateEventWatch?.(job, assertProposedJobCurrent);
      } else {
        const evaluate = state.deps.evaluateCronTrigger;
        if (!evaluate) {
          throw new TypeError("Watch not saved. Condition checks are unavailable.");
        }
        const occurrence = await admitCronOccurrence(
          state,
          job,
          resolveCronJobEffectiveAgentId(job, resolveCurrentDefaultAgentId(state)),
        );
        try {
          const paused = resolvePausedOccurrence(job, occurrence);
          if (paused) {
            throw new TypeError(paused.error);
          }
          const check = await evaluate({
            occurrence,
            job,
            script: trigger.script,
            state: job.state.triggerState,
            deliveryAttemptFence: null,
            assertProposedJobCurrent,
          });
          if (check.kind === "error" || check.checks?.some((item) => "requestRepair" in item)) {
            throw new TypeError(
              "Watch not saved. The source could not be checked. Use a read-only tool that can access it. If access is missing, explain what needs to be connected.",
            );
          }
          if (!check.fire && Object.hasOwn(check, "state") && !job.requiresOperatorSource) {
            const change = mutation.kind === "add" ? mutation.input : mutation.patch;
            change.state = { ...change.state, triggerState: check.state };
            job.state.triggerState = check.state;
          }
        } finally {
          occurrence.release();
        }
      }
    } catch (error) {
      options?.onPlanRejected?.();
      throw error;
    }
    return await locked(state, async () => {
      assertProposedJobCurrent();
      return await commit();
    });
  };
}

async function finishMutation<T extends CronStoredJob>(result: T | (() => Promise<T>)): Promise<T> {
  return typeof result === "function" ? await result() : result;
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
  return await locked(state, async () => {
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
    const mutation: CronJobMutation = {
      kind: "add",
      createdAtMs: opts?.streamExecApproval?.createdAtMs,
      input: { ...normalizedInput, id: normalizedId ?? crypto.randomUUID() },
      matchingJobIds: opts?.matchesExisting
        ? (state.store?.jobs.filter(opts.matchesExisting).map((job) => job.id) ?? [])
        : undefined,
      options: {
        pluginCommand: opts?.pluginCommand,
        pluginCommandSourceDigest: opts?.pluginCommandSourceDigest,
        streamSandbox: opts?.streamSandbox,
        streamOperatorSource: opts?.streamOperatorSource,
        enabledExplicit: opts?.enabledExplicit,
        keepDeclarationFor: opts?.keepDeclarationFor,
        systemOwned: opts?.systemOwned,
        createdActor: opts?.createdActor,
        sourceConversation: opts?.sourceConversation,
        operatorSource: opts?.operatorSource,
        directGatewayCapture: opts?.directGatewayCapture,
        skillLibrarySelections: opts?.skillLibrarySelections,
        scheduledToolPolicy: opts?.scheduledToolPolicy,
        toolsAllowProvenance: opts?.toolsAllowProvenance,
        toolsAllowExecTarget: opts?.toolsAllowExecTarget,
        captured: false,
      },
    };
    const mutationSnapshot = {
      nowMs: state.deps.nowMs(),
      scheduler: await captureCronSchedulerSnapshot(state, configuredChannels, source),
    };
    const plan = await prepareCronJobMutation(
      state,
      source,
      mutation,
      mutationSnapshot,
      (previousJob, nextJob) => {
        if (clearMovedFailureAlertAccount(state, previousJob, nextJob)) {
          mutation.options.clearFailureAlertAccount = true;
        }
      },
    )
      .then((prepared) => {
        if (prepared.job) {
          opts?.validateJob?.(prepared.job);
        }
        return prepared;
      })
      .catch((error: unknown) => {
        opts?.onPlanRejected?.();
        throw error;
      });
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
    return await commitWatchChange<CronAddResult>(
      state,
      job,
      existing,
      mutation,
      source,
      opts,
      async () => {
        source.assertCurrent();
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
            ? { id: existing.id, configRevision: resolveCronJobConfigRevision(existing) }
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
    );
  })
    .then(finishMutation<CronAddResult>)
    .catch(async (error: unknown) => {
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

export async function resolveLastCronChannel(
  state: CronServiceState,
  job: CronStoredJob,
  patch: CronJobPatch,
): Promise<string | undefined> {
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
    sessionKey: resolveCronDeliverySessionKey(job),
  };
  try {
    return (await state.deps.resolveOriginDeliveryContext?.(route))?.channel;
  } catch {
    return undefined;
  }
}

async function updateLoadedJob(params: {
  state: CronServiceState;
  source: ReturnType<typeof captureCronJobMutationSource>;
  id: string;
  patch: CronJobPatch;
  precondition?: CronUpdatePrecondition;
  opts?: CronUpdateOptions;
}) {
  const { state, source, id, patch, precondition, opts } = params;
  source.assertCurrent();
  warnIfDisabled(state, "update");
  await ensureLoadedForOperation(state);
  const job = findJobOrThrow(state, id);
  const now = state.deps.nowMs();
  const configuredChannels = cronPatchTouchesDeliveryResolution(patch)
    ? await resolveConfiguredChannelsForValidation(state)
    : undefined;
  await precondition?.(structuredClone(job), now);
  const lastChannel = await resolveLastCronChannel(state, job, patch);
  source.assertCurrent();
  const mutation: CronJobMutation = {
    kind: "update",
    id,
    patch: { ...patch },
    options: {
      streamSandbox: opts?.streamSandbox,
      streamOperatorSource: opts?.streamOperatorSource,
      operatorSource: opts?.operatorSource,
      directGatewayCapture: opts?.directGatewayCapture,
      operatorSourceExecutionRevision: opts?.operatorSourceExecutionRevision,
      sourceConversation: opts?.sourceConversation,
      inferenceBinding: opts?.inferenceBinding,
      scheduledToolPolicy: opts?.scheduledToolPolicy,
      toolsAllowProvenance: opts?.toolsAllowProvenance,
      toolsAllowExecTarget: opts?.toolsAllowExecTarget,
      bindSourceConversation: opts?.bindSourceConversation,
      watchedCommandExited: opts?.watchedCommandExited,
      offerOwnerProfileId: opts?.offerOwnerProfileId,
      expectedOfferedOwner: opts?.expectedOfferedOwner,
      requireOwnerReauthorization: opts?.requireOwnerReauthorization,
      reauthorizeOpenClawId: opts?.reauthorizeOpenClawId,
      operatorSourceCaptured: opts?.operatorSourceCaptured,
      adoptPersonalOwner: opts?.adoptPersonalOwner,
      captured: false,
    },
  };
  const mutationSnapshot = {
    nowMs: now,
    scheduler: await captureCronSchedulerSnapshot(state, configuredChannels, source),
  };
  const plan = await prepareCronJobMutation(
    state,
    source,
    mutation,
    mutationSnapshot,
    (storedJob, nextJob) => {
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
    },
  );
  const nextJob = plan.job;
  const previousJob = plan.previous.jobs.find((entry) => entry.id === id);
  if (!nextJob || !previousJob) {
    throw new Error(`unknown cron job id: ${id}`);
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
  return await commitWatchChange(state, nextJob, previousJob, mutation, source, opts, async () => {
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
      preconditionJob: precondition ? job : undefined,
      mutationMethod: "cron.update",
      jobMutation: mutation,
      jobMutationSnapshot: mutationSnapshot,
    });
    const warning = await state.deps.deferredNoticeWarning?.(previousJob, committedJob);
    return warning ? { ...committedJob, warning } : committedJob;
  });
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
  return await locked(
    state,
    async () => await updateLoadedJob({ state, source, id, patch, opts }),
  ).then(finishMutation);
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
  return await locked(
    state,
    async () => await updateLoadedJob({ state, source, id, patch, precondition, opts }),
  ).then(finishMutation);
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
        scheduler: await captureCronSchedulerSnapshot(state),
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
      const message = `Cron job ${id} was removed, but session cleanup failed: ${String(error)}. Use openclaw sessions list --json, then openclaw sessions delete to retry.`;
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
          scheduler: await captureCronSchedulerSnapshot(state),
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

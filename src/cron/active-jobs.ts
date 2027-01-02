import {
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunContext,
  type OperationalRunInstanceRef,
} from "../agents/admitted-run-context.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import type { ReplyOperationObservation } from "../sessions/reply-operation-state.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type CronActiveJobState = {
  activeJobs: Map<string, CronActiveJobMarker>;
  selfRemovalOwners: WeakMap<() => void, () => CronActiveJobMarker | undefined>;
  admittedJobRuns: WeakMap<
    CronActiveJobMarker,
    {
      context: AdmittedRunContext;
      assertActive: NonNullable<ReturnType<typeof resolveAdmittedRunActiveAssertion>>;
    }
  >;
  generation: number;
  nextToken: number;
  emptyWaiters: Set<() => void>;
};

const CRON_ACTIVE_JOB_STATE_KEY = Symbol.for("openclaw.cron.activeJobs");

export function bindCronJobAdmittedRun(
  marker: CronActiveJobMarker | undefined,
  context: AdmittedRunContext,
  signal: AbortSignal,
): void {
  const assertActive = resolveAdmittedRunActiveAssertion(context, signal);
  if (marker && assertActive && isCronActiveJobMarkerCurrent(marker)) {
    getCronActiveJobState().admittedJobRuns.set(marker, { context, assertActive });
  }
}

export function bindCronSelfRemovalCommitGuard(
  jobId: string,
  instance: OperationalRunInstanceRef,
  commitGuard: () => void,
  assertCallerActive: () => void,
): () => void {
  const { admittedJobRuns, selfRemovalOwners } = getCronActiveJobState();
  const marker = getCurrentCronActiveJobMarker(jobId);
  const owner = marker && admittedJobRuns.get(marker);
  const assertBinding = () => {
    if (
      !marker ||
      !owner ||
      owner.context.operationalRunInstance.instanceId !== instance.instanceId ||
      getCurrentCronActiveJobMarker(jobId) !== marker ||
      admittedJobRuns.get(marker) !== owner
    ) {
      throw new TypeError(
        "Cron self-removal requires the exact live run; the job was not removed.",
      );
    }
    owner.assertActive.assertScopeCurrent();
    return owner;
  };
  let validated = false;
  const selfRemovalGuard = () => {
    validated = false;
    commitGuard();
    assertCallerActive();
    assertBinding().assertActive();
    validated = true;
  };
  selfRemovalOwners.set(selfRemovalGuard, () => {
    try {
      if (!validated) {
        return undefined;
      }
      assertBinding();
      return marker;
    } catch {
      return undefined;
    }
  });
  return selfRemovalGuard;
}

export function bindCronReportRemovalCommitGuard(
  jobId: string,
  reportingRunId: string | undefined,
  commitGuard: () => void,
): void {
  const { admittedJobRuns, selfRemovalOwners } = getCronActiveJobState();
  const marker = getCurrentCronActiveJobMarker(jobId);
  const run = marker && admittedJobRuns.get(marker)?.context.operationalRunInstance;
  if (run && run.runId === reportingRunId) {
    selfRemovalOwners.set(commitGuard, () => marker);
  }
}

export type WatcherMatch = {
  completion: "blocked" | "current" | "transfer";
  retryReplacement: boolean;
};

export type CronActiveJobMarker = {
  jobId: string;
  agentId?: string;
  sessionKey?: string;
  stateIdentityKey?: string;
  storeKey?: string;
  generation: number;
  token: number;
  operatorProfileId?: string;
  cancellation?:
    | { kind: "bound"; cancel: (reason: string) => void }
    | { kind: "requested"; reason: string };
  scheduleMutated?: true;
  oneShotMoved?: true;
  deferredNoticeIds?: Set<string>;
  unreadNoticeThroughMs?: number;
  exposedNoticeThroughMs?: number;
  onceIntervalChangeId?: string;
  onceNonTimingEdit?: WatcherMatch;
  triggerMutated?: true;
  messageSourceAuthorityRevoked?: true;
  jobRemoved?: true;
  selfRemovalAccepted?: true;
  preserveAcrossGenerationAdvance?: boolean;
  onInactive?: Set<() => void>;
  inactiveNotified?: true;
  idleAdmissionWait?: { replyOperation?: ReplyOperationObservation };
};

function getCronActiveJobState(): CronActiveJobState {
  const state = resolveGlobalSingleton<CronActiveJobState>(CRON_ACTIVE_JOB_STATE_KEY, () => ({
    activeJobs: new Map<string, CronActiveJobMarker>(),
    selfRemovalOwners: new WeakMap(),
    admittedJobRuns: new WeakMap(),
    generation: 0,
    nextToken: 1,
    emptyWaiters: new Set<() => void>(),
  }));
  state.generation ??= 0;
  state.nextToken ??= 1;
  state.activeJobs ??= new Map<string, CronActiveJobMarker>();
  state.selfRemovalOwners ??= new WeakMap();
  state.admittedJobRuns ??= new WeakMap();
  state.emptyWaiters ??= new Set<() => void>();
  return state;
}

function getActiveCronJobCountForGeneration(state: CronActiveJobState) {
  let active = 0;
  for (const marker of state.activeJobs.values()) {
    if (isMarkerActiveInGeneration(marker, state.generation)) {
      active += 1;
    }
  }
  return active;
}

function isMarkerActiveInGeneration(marker: CronActiveJobMarker, generation: number) {
  return marker.generation === generation || marker.preserveAcrossGenerationAdvance === true;
}

function getCurrentCronActiveJobMarker(jobId: string): CronActiveJobMarker | undefined {
  if (!jobId) {
    return undefined;
  }
  const state = getCronActiveJobState();
  const marker = state.activeJobs.get(jobId);
  return marker && isMarkerActiveInGeneration(marker, state.generation) ? marker : undefined;
}

function notifyActiveCronJobWaitersIfEmpty(state: CronActiveJobState) {
  if (getActiveCronJobCountForGeneration(state) > 0) {
    return;
  }
  for (const resolve of state.emptyWaiters) {
    resolve();
  }
  state.emptyWaiters.clear();
}

function notifyCronJobInactive(marker: CronActiveJobMarker) {
  if (marker.inactiveNotified) {
    return;
  }
  marker.inactiveNotified = true;
  for (const callback of marker.onInactive ?? []) {
    callback();
  }
  marker.onInactive?.clear();
}

export function markCronJobActive(
  jobId: string,
  opts?: {
    agentId?: string;
    sessionKey?: string;
    stateIdentityKey?: string;
    storeKey?: string;
    preserveAcrossGenerationAdvance?: boolean;
  },
): CronActiveJobMarker | undefined {
  if (!jobId) {
    return undefined;
  }
  const state = getCronActiveJobState();
  const token = state.nextToken;
  state.nextToken += 1;
  const marker: CronActiveJobMarker = {
    jobId,
    ...(opts?.agentId ? { agentId: opts.agentId } : {}),
    ...(opts?.sessionKey ? { sessionKey: opts.sessionKey } : {}),
    ...(opts?.stateIdentityKey ? { stateIdentityKey: opts.stateIdentityKey } : {}),
    ...(opts?.storeKey ? { storeKey: opts.storeKey } : {}),
    generation: state.generation,
    token,
    ...(opts?.preserveAcrossGenerationAdvance ? { preserveAcrossGenerationAdvance: true } : {}),
  };
  state.activeJobs.set(jobId, marker);
  notifyGatewayWorkMetricsChanged();
  return marker;
}

export function clearCronJobActive(jobId: string, marker?: CronActiveJobMarker) {
  if (!jobId) {
    return;
  }
  const state = getCronActiveJobState();
  const activeMarker = state.activeJobs.get(jobId);
  if (
    activeMarker &&
    (!marker || (marker.jobId === jobId && marker.token === activeMarker.token))
  ) {
    state.activeJobs.delete(jobId);
    notifyCronJobInactive(activeMarker);
  } else if (marker?.jobId === jobId) {
    notifyCronJobInactive(marker);
  }
  notifyActiveCronJobWaitersIfEmpty(state);
  notifyGatewayWorkMetricsChanged();
}

export function activeCronJobNoticeIds(jobId: string): Set<string> | undefined {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (!marker) {
    return undefined;
  }
  marker.deferredNoticeIds ??= new Set();
  return marker.deferredNoticeIds;
}

export function noteActiveCronJobScheduleMutation(
  jobId: string,
  onceIntervalChangeId?: string,
): void {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (marker) {
    marker.onceIntervalChangeId =
      (marker.scheduleMutated && marker.onceIntervalChangeId === undefined) ||
      (marker.onceNonTimingEdit?.completion ?? "transfer") !== "transfer"
        ? undefined
        : onceIntervalChangeId;
    marker.scheduleMutated = true;
  }
}

export function noteActiveCronJobOneShotMove(jobId: string): void {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (marker) {
    marker.oneShotMoved = true;
  }
}

export function noteActiveCronJobNonTimingEdit(jobId: string, match: WatcherMatch): void {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (marker) {
    const previous = marker.onceNonTimingEdit;
    const completion =
      previous?.completion === "blocked" || match.completion === "blocked"
        ? "blocked"
        : previous?.completion === "current" || match.completion === "current"
          ? "current"
          : "transfer";
    marker.onceNonTimingEdit = {
      completion,
      retryReplacement: previous?.retryReplacement === true || match.retryReplacement,
    };
    if (completion !== "transfer") {
      marker.onceIntervalChangeId = undefined;
    }
  }
}

export function noteActiveCronJobTriggerMutation(jobId: string): void {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (marker) {
    marker.triggerMutated = true;
  }
}

export function noteActiveCronJobMessageSourceAuthorityMutation(jobId: string): void {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (marker) {
    marker.messageSourceAuthorityRevoked = true;
  }
}

export function noteActiveCronJobRemoval(
  jobId: string,
  commitGuard?: () => void,
  afterRemoval?: (marker: CronActiveJobMarker | undefined) => void,
): CronActiveJobMarker | undefined {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (!marker) {
    afterRemoval?.(undefined);
    return undefined;
  }
  marker.scheduleMutated = true;
  marker.jobRemoved = true;
  try {
    if (!commitGuard || getCronActiveJobState().selfRemovalOwners.get(commitGuard)?.() !== marker) {
      requestCronActiveJobMarkerCancellation(marker, "Cron job removed by operator.");
    } else {
      marker.selfRemovalAccepted = true;
    }
  } finally {
    afterRemoval?.(marker);
  }
  return marker;
}

export function isCronSelfRemovalCurrent(marker: CronActiveJobMarker | undefined): boolean {
  return (
    marker?.selfRemovalAccepted === true &&
    marker.cancellation?.kind !== "requested" &&
    getCurrentCronActiveJobMarker(marker.jobId) === marker
  );
}

function requestCronActiveJobMarkerCancellation(marker: CronActiveJobMarker, reason: string): void {
  const cancellation = marker.cancellation;
  if (cancellation?.kind === "requested") {
    return;
  }
  marker.cancellation = { kind: "requested", reason };
  cancellation?.cancel(reason);
}

export function requestActiveCronJobCancellation(
  jobId: string,
  reason: string,
  revokedSchedule?: { stateIdentityKey: string; storeKey: string },
): boolean {
  const marker = getCurrentCronActiveJobMarker(jobId);
  if (!marker) {
    return false;
  }
  if (revokedSchedule) {
    if (
      marker.stateIdentityKey !== revokedSchedule.stateIdentityKey ||
      marker.storeKey !== revokedSchedule.storeKey
    ) {
      return false;
    }
    marker.messageSourceAuthorityRevoked = true;
    marker.scheduleMutated = true;
    marker.triggerMutated = true;
  }
  requestCronActiveJobMarkerCancellation(marker, reason);
  return true;
}

export function bindActiveCronJobOperator(jobId: string): (profileId: string | undefined) => void {
  const marker = getCurrentCronActiveJobMarker(jobId);
  return (profileId) => {
    if (marker) {
      marker.operatorProfileId = profileId;
    }
  };
}

export function noteActiveCronJobOperator(jobId: string, profileId: string | undefined): void {
  bindActiveCronJobOperator(jobId)(profileId);
}

export function requestActiveCronJobCancellationsFor(
  profileId: string,
  reason: string,
): Set<string> {
  const runIds = new Set<string>();
  for (const jobId of listActiveCronJobIds()) {
    const marker = getCurrentCronActiveJobMarker(jobId);
    if (marker?.operatorProfileId === profileId) {
      requestCronActiveJobMarkerCancellation(marker, reason);
      const run = getCronActiveJobState().admittedJobRuns.get(marker)?.context;
      if (run) {
        runIds.add(run.operationalRunInstance.runId);
      }
    }
  }
  return runIds;
}

export function captureActiveCronJobAgentDeletion(
  agentId: string,
  stateIdentityKey: string,
): () => void {
  const state = getCronActiveJobState();
  const markers = [...state.activeJobs.values()].filter(
    (marker) =>
      marker.agentId === agentId &&
      marker.stateIdentityKey === stateIdentityKey &&
      isMarkerActiveInGeneration(marker, state.generation),
  );
  return () => {
    for (const marker of markers) {
      if (getCurrentCronActiveJobMarker(marker.jobId) === marker) {
        requestCronActiveJobMarkerCancellation(marker, "Cron job agent deletion began.");
      }
    }
  };
}

export function isCronJobActive(jobId: string) {
  return getCurrentCronActiveJobMarker(jobId) !== undefined;
}

export function listActiveCronJobIds(): string[] {
  return [...getCronActiveJobState().activeJobs.keys()].filter(isCronJobActive);
}

export function hasActiveCronJobsForAgent(
  agentId: string,
  exceptJobId?: string,
  options?: { excludeIdleWaiters?: true },
): boolean {
  for (const marker of getCronActiveJobState().activeJobs.values()) {
    if (
      marker.jobId !== exceptJobId &&
      !(options?.excludeIdleWaiters && marker.idleAdmissionWait) &&
      !marker.inactiveNotified &&
      (!marker.agentId || marker.agentId === agentId)
    ) {
      return true;
    }
  }
  return false;
}

export function markCronJobWaitingForIdle(
  marker: CronActiveJobMarker | undefined,
  replyOperation?: ReplyOperationObservation,
): () => void {
  if (!marker || !isCronActiveJobMarkerCurrent(marker)) {
    throw new Error("Cron idle admission lost its active run marker");
  }
  const waiting = { replyOperation };
  marker.idleAdmissionWait = waiting;
  notifyGatewayWorkMetricsChanged();
  return () => {
    if (marker.idleAdmissionWait === waiting) {
      delete marker.idleAdmissionWait;
      notifyGatewayWorkMetricsChanged();
    }
  };
}

export function isCronReplyOperationWaitingForIdle(operation: ReplyOperationObservation): boolean {
  if (operation.abortSignal.aborted || operation.result) {
    return false;
  }
  for (const marker of getCronActiveJobState().activeJobs.values()) {
    if (
      marker.idleAdmissionWait?.replyOperation === operation &&
      isCronActiveJobMarkerCurrent(marker)
    ) {
      return true;
    }
  }
  return false;
}

export function onCronJobInactive(
  marker: CronActiveJobMarker | undefined,
  callback: () => void,
): void {
  if (!marker || marker.inactiveNotified) {
    callback();
    return;
  }
  marker.onInactive ??= new Set<() => void>();
  marker.onInactive.add(callback);
}

export function isCronActiveJobMarkerCurrent(marker: CronActiveJobMarker | undefined) {
  if (!marker) {
    return true;
  }
  const state = getCronActiveJobState();
  const activeMarker = state.activeJobs.get(marker.jobId);
  return (
    activeMarker?.token === marker.token && isMarkerActiveInGeneration(marker, state.generation)
  );
}

export function getActiveCronJobCount() {
  return getActiveCronJobCountForGeneration(getCronActiveJobState());
}

export async function waitForActiveCronJobs(timeoutMs: number): Promise<{
  drained: boolean;
  active: number;
}> {
  const state = getCronActiveJobState();
  if (getActiveCronJobCountForGeneration(state) === 0) {
    return { drained: true, active: 0 };
  }
  await new Promise<void>((resolve) => {
    const waiter = () => {
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(
      () => {
        state.emptyWaiters.delete(waiter);
        resolve();
      },
      Math.max(0, Math.floor(timeoutMs)),
    );
    state.emptyWaiters.add(waiter);
  });
  const active = getActiveCronJobCountForGeneration(state);
  return {
    drained: active === 0,
    active,
  };
}

export function advanceCronActiveJobGeneration() {
  const state = getCronActiveJobState();
  state.generation += 1;
  for (const [jobId, marker] of state.activeJobs) {
    if (marker.preserveAcrossGenerationAdvance === true) {
      continue;
    }
    if (marker.generation < state.generation - 1) {
      state.activeJobs.delete(jobId);
      notifyCronJobInactive(marker);
    }
  }
  notifyActiveCronJobWaitersIfEmpty(state);
  notifyGatewayWorkMetricsChanged();
}

export function resetCronActiveJobs() {
  const state = getCronActiveJobState();
  state.generation += 1;
  for (const marker of state.activeJobs.values()) {
    notifyCronJobInactive(marker);
  }
  state.activeJobs.clear();
  notifyActiveCronJobWaitersIfEmpty(state);
  notifyGatewayWorkMetricsChanged();
}

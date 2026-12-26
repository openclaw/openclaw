import type {
  CoreModelRequestOwnerGeneration,
  DiagnosticEmbeddedRunOwner,
} from "../infra/diagnostic-model-request-provenance.js";
import {
  type DiagnosticRepeatedRequestActivity,
  mergeRepeatedRequestActivity,
} from "./diagnostic-repeated-request-activity.js";
import {
  queueRecoveryCutoffCleanup,
  shouldIgnoreRecoveredOwnerStartEvent,
  type DiagnosticRecoveryActivity,
} from "./diagnostic-run-activity-recovery.js";

export type SessionActivity = DiagnosticRepeatedRequestActivity &
  DiagnosticRecoveryActivity & {
    sessionId?: string;
    sessionKey?: string;
    lastProgressAt: number;
    lastProgressReason?: string;
    lastProgressSequence?: number;
  };

let diagnosticActivitySequence = 0;

export type DiagnosticBackendActivity = {
  deadlineAtMs: number;
  assertCurrent: () => void;
};

export type DiagnosticOwnerRegistration = {
  activity: SessionActivity;
  owner: DiagnosticEmbeddedRunOwner;
  backendActivity?: DiagnosticBackendActivity;
  retryWait?: {
    deadlineAtMs: number;
    assertCurrent: () => void;
    close: () => void;
  };
};

export const activityByRef = new Map<string, SessionActivity>();
export const activityByRunId = new Map<string, SessionActivity>();

export function releaseIdleRunId(activity: SessionActivity, runId: string | undefined): void {
  if (!runId || activityByRunId.get(runId) !== activity) {
    return;
  }
  for (const markers of [
    activity.activeEmbeddedRuns,
    activity.activeTools,
    activity.activeModelCalls,
    ...activity.activeCoreModelCalls.values(),
  ]) {
    for (const marker of markers.values()) {
      if (marker.runId === runId) {
        return;
      }
    }
  }
  activityByRunId.delete(runId);
}

export function clearDiagnosticSessionActivity(sessionId: string): void {
  const retired = activityByRef.get(`id:${sessionId}`);
  if (!retired) {
    return;
  }
  for (const index of [activityByRef, activityByRunId]) {
    index.forEach((activity, ref) => {
      if (activity === retired) {
        index.delete(ref);
      }
    });
  }
}

export const embeddedRunIndex = {
  remove(activity: SessionActivity, workKey: string): void {
    const embeddedRun = activity.activeEmbeddedRuns.get(workKey);
    if (!embeddedRun) {
      return;
    }
    activity.activeEmbeddedRuns.delete(workKey);
    const runIdStillActive = Array.from(activity.activeEmbeddedRuns.values()).some(
      (candidate) => candidate.runId === embeddedRun.runId,
    );
    if (!runIdStillActive && activityByRunId.get(embeddedRun.runId) === activity) {
      activityByRunId.delete(embeddedRun.runId);
    }
  },
  clear(activity: SessionActivity): void {
    for (const { runId } of activity.activeEmbeddedRuns.values()) {
      if (activityByRunId.get(runId) === activity) {
        activityByRunId.delete(runId);
      }
    }
    activity.activeEmbeddedRuns.clear();
  },
};
export const activeDiagnosticOwners = new Map<
  CoreModelRequestOwnerGeneration,
  DiagnosticOwnerRegistration
>();
export function sessionRefs(params: { sessionId?: string; sessionKey?: string }): string[] {
  const refs: string[] = [];
  const sessionId = params.sessionId?.trim();
  const sessionKey = params.sessionKey?.trim();
  if (sessionId) {
    refs.push(`id:${sessionId}`);
  }
  if (sessionKey) {
    refs.push(`key:${sessionKey}`);
  }
  return refs;
}

function registerSessionActivityRefs(
  activity: SessionActivity,
  params: {
    sessionId?: string;
    sessionKey?: string;
    runId?: string;
    seq?: number;
    registerRunId?: boolean;
  },
): void {
  activity.sessionId ??= params.sessionId;
  activity.sessionKey ??= params.sessionKey;
  for (const ref of sessionRefs(params)) {
    activityByRef.set(ref, activity);
  }
  if (
    params.registerRunId !== false &&
    params.runId &&
    !shouldIgnoreRecoveredOwnerStartEvent(activity, params)
  ) {
    activityByRunId.set(params.runId, activity);
  }
}

function replaceSessionActivityReferences(source: SessionActivity, target: SessionActivity): void {
  for (const index of [activityByRef, activityByRunId]) {
    for (const [key, activity] of index) {
      if (activity === source) {
        index.set(key, target);
      }
    }
  }
}

function mergeSessionActivity(target: SessionActivity, source: SessionActivity): void {
  target.sessionId ??= source.sessionId;
  target.sessionKey ??= source.sessionKey;
  for (const [key, embeddedRun] of source.activeEmbeddedRuns) {
    const existing = target.activeEmbeddedRuns.get(key);
    if (existing && existing.runId !== embeddedRun.runId) {
      embeddedRunIndex.remove(target, key);
    }
    target.activeEmbeddedRuns.set(key, embeddedRun);
  }
  for (const [key, tool] of source.activeTools) {
    target.activeTools.set(key, tool);
  }
  for (const [key, modelCall] of source.activeModelCalls) {
    target.activeModelCalls.set(key, modelCall);
  }
  for (const [generation, modelCalls] of source.activeCoreModelCalls) {
    target.activeCoreModelCalls.set(generation, modelCalls);
  }
  for (const registration of activeDiagnosticOwners.values()) {
    if (registration.activity === source) {
      registration.activity = target;
    }
  }
  for (const [ownerRef, cutoff] of source.recoveredOwnerStartEventCutoffs) {
    target.recoveredOwnerStartEventCutoffs.set(
      ownerRef,
      Math.max(cutoff, target.recoveredOwnerStartEventCutoffs.get(ownerRef) ?? 0),
    );
  }
  queueRecoveryCutoffCleanup(target);
  const sourceProgressIsNewer =
    source.lastProgressSequence !== undefined
      ? target.lastProgressSequence === undefined ||
        source.lastProgressSequence > target.lastProgressSequence
      : target.lastProgressSequence === undefined && source.lastProgressAt > target.lastProgressAt;
  if (sourceProgressIsNewer) {
    target.lastProgressAt = source.lastProgressAt;
    target.lastProgressReason = source.lastProgressReason;
    target.lastProgressSequence = source.lastProgressSequence;
  }
  mergeRepeatedRequestActivity(target, source);
  replaceSessionActivityReferences(source, target);
}

export function resolveSessionActivity(params: {
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  seq?: number;
  create?: boolean;
  registerRunId?: boolean;
}): SessionActivity | undefined {
  let activity = params.runId ? activityByRunId.get(params.runId) : undefined;
  const refs = sessionRefs(params);

  for (const ref of refs) {
    const byRef = activityByRef.get(ref);
    if (!byRef) {
      continue;
    }
    if (!activity) {
      activity = byRef;
    } else if (activity !== byRef) {
      mergeSessionActivity(activity, byRef);
    }
  }

  if (activity) {
    registerSessionActivityRefs(activity, params);
    return activity;
  }

  if (!params.create || refs.length === 0) {
    return undefined;
  }

  const created: SessionActivity = {
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    activeEmbeddedRuns: new Map(),
    activeTools: new Map(),
    activeModelCalls: new Map(),
    activeCoreModelCalls: new Map(),
    recoveredOwnerStartEventCutoffs: new Map(),
    lastProgressAt: Date.now(),
  };
  registerSessionActivityRefs(created, params);
  return created;
}

export function touchSessionActivity(
  activity: SessionActivity,
  reason: string,
  now = Date.now(),
): void {
  activity.lastProgressAt = now;
  activity.lastProgressReason = reason;
  activity.lastProgressSequence = ++diagnosticActivitySequence;
}

import { resolveSubagentChildAuthority } from "../agents/subagents/registry/subagent-child-owner-match.js";
import {
  ensureSubagentControllerOwnsRun,
  resolveSubagentController,
} from "../agents/subagents/registry/subagent-control-scope.js";
import {
  getCurrentSubagentRunOwner,
  subagentRuns,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "../agents/subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { isSameSubagentRunOwner } from "../agents/subagents/registry/subagent-run-generation.js";
import { isUndispatchedFailure } from "../agents/subagents/registry/subagent-run-recovery-control.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { TrustedSubagentResume } from "./in-process-subagent-resume.js";
import type { GatewayContextResolver, TrustedAgentToolCaller } from "./server-methods/types.js";

export function shouldResumeParentSubagent(params: {
  cfg: OpenClawConfig;
  caller: TrustedAgentToolCaller;
  childSessionKey: string;
}): boolean {
  const entry = getLatestLiveSubagentRunByChildSessionKey(
    params.childSessionKey,
    (candidate) => candidate.pauseReason === "sessions_yield",
  );
  if (!entry || entry.expectsCompletionMessage !== true) {
    return false;
  }
  const controllerStorePath = entry.controllerSessionKey?.trim()
    ? entry.controllerStorePath
    : entry.requesterStorePath;
  if (controllerStorePath === undefined) {
    return false;
  }
  const controller = resolveSubagentController({
    cfg: params.cfg,
    agentId: params.caller.agentId,
    agentSessionKey: params.caller.sessionKey,
  });
  return (
    controller.controlScope === "children" &&
    ensureSubagentControllerOwnsRun({ cfg: params.cfg, controller, entry }) === undefined
  );
}

function requirePausedChild(
  cfg: OpenClawConfig,
  caller: TrustedAgentToolCaller,
  key: string,
  undispatched = false,
) {
  caller.assertCurrent?.();
  const controller = resolveSubagentController({
    cfg,
    agentId: caller.agentId,
    agentSessionKey: caller.sessionKey,
  });
  const entry = getLatestLiveSubagentRunByChildSessionKey(key, (candidate) =>
    undispatched ? isUndispatchedFailure(candidate) : candidate.pauseReason === "sessions_yield",
  );
  const authority = entry && resolveSubagentChildAuthority(entry);
  if (
    !entry ||
    authority?.status === "mismatch" ||
    typeof entry.execution.endedAt !== "number" ||
    entry.killIntent ||
    entry.killReconciliation ||
    entry.suppressAnnounceReason ||
    (!undispatched && entry.cleanupCompletedAt !== undefined) ||
    (entry.execution.suppressSessionEffects && authority?.status !== "legacy-unverified")
  ) {
    throw new Error(
      "Task resume requires a currently paused native child; inspect subagents first.",
    );
  }
  if (
    controller.controlScope !== "children" ||
    ensureSubagentControllerOwnsRun({ cfg, controller, entry })
  ) {
    throw new Error("Task resume is limited to children controlled by the calling session.");
  }
  if (!undispatched && entry.expectsCompletionMessage === false) {
    throw new Error("Task resume requires a child with task-owned completion.");
  }
  return entry;
}

export function bindParentSubagentResume(params: {
  cfg: OpenClawConfig;
  caller: TrustedAgentToolCaller;
  childSessionKey: string;
  childSessionId: string;
  childLifecycleRevision?: string;
  undispatched?: boolean;
  expected?: SubagentRunRecord;
}): TrustedSubagentResume {
  if (!params.childSessionId) {
    throw new Error("Task resume requires an existing child session.");
  }
  const entry = requirePausedChild(
    params.cfg,
    params.caller,
    params.childSessionKey,
    params.undispatched,
  );
  if (
    (params.expected && !isSameSubagentRunOwner(entry, params.expected)) ||
    resolveSubagentChildAuthority(entry, {
      sessionId: params.childSessionId,
      lifecycleRevision: params.childLifecycleRevision,
    }).status === "mismatch"
  ) {
    throw new Error(
      "Paused child session incarnation changed or is unresolved; inspect subagents again.",
    );
  }
  return Object.freeze({
    caller: params.caller,
    childSessionKey: params.childSessionKey,
    childSessionId: params.childSessionId,
    childLifecycleRevision: params.childLifecycleRevision,
    previousRunId: entry.runId,
    taskRunId: entry.taskRunId ?? entry.runId,
    generation: entry.generation,
    createdAt: entry.createdAt,
  });
}

export function assertParentSubagentResumeCurrent(params: {
  cfg: OpenClawConfig;
  resume: TrustedSubagentResume;
  sessionKey: string | undefined;
  sessionId: string;
  sessionLifecycleRevision?: string;
}): SubagentRunRecord {
  const { resume } = params;
  resume.recovery?.assertCurrent();
  const entry = requirePausedChild(
    params.cfg,
    resume.caller,
    resume.childSessionKey,
    Boolean(resume.recovery?.failedInput),
  );
  if (
    params.sessionKey !== resume.childSessionKey ||
    params.sessionId !== resume.childSessionId ||
    params.sessionLifecycleRevision !== resume.childLifecycleRevision ||
    resolveSubagentChildAuthority(entry, {
      sessionId: resume.childSessionId,
      lifecycleRevision: resume.childLifecycleRevision,
    }).status === "mismatch" ||
    entry.runId !== resume.previousRunId ||
    (entry.taskRunId ?? entry.runId) !== resume.taskRunId ||
    entry.generation !== resume.generation ||
    entry.createdAt !== resume.createdAt ||
    (entry.execution.transcriptTarget?.sessionId !== undefined &&
      entry.execution.transcriptTarget.sessionId !== resume.childSessionId)
  ) {
    throw new Error("Paused task or child session changed before resume; inspect subagents again.");
  }
  return entry;
}

export function assertParentSubagentResumeSuccessorCurrent(
  resume: TrustedSubagentResume,
  runId: string,
  adopted: SubagentRunRecord,
): void {
  const current = getCurrentSubagentRunOwner(subagentRuns, adopted);
  if (
    !current ||
    current.runId !== runId ||
    current.childSessionKey !== resume.childSessionKey ||
    current.taskRunId !== resume.taskRunId ||
    current.pauseReason ||
    current.killIntent ||
    current.killReconciliation ||
    typeof current.execution.endedAt === "number"
  ) {
    throw new Error("Resumed task no longer owns this execution.");
  }
}

export async function prepareParentSubagentResume(params: {
  cfg: OpenClawConfig;
  resume: TrustedSubagentResume;
  sessionKey: string | undefined;
  getSessionId: () => string;
  runId: string;
  task: string;
  assertAdmissionCurrent: () => SessionEntry | undefined;
  onAdopted?: (entry: SubagentRunRecord) => void;
  gatewayContextResolver?: GatewayContextResolver;
}): Promise<() => Promise<SubagentRunRecord>> {
  const runtime = await import("../agents/subagents/registry/subagent-registry.js");
  return async () => {
    const sessionEntry = params.assertAdmissionCurrent();
    const expected = assertParentSubagentResumeCurrent({
      ...params,
      sessionId: params.getSessionId(),
      sessionLifecycleRevision: sessionEntry?.lifecycleRevision,
    });
    let published: SubagentRunRecord | undefined;
    const admission = {
      childSessionKey: params.resume.childSessionKey,
      sessionEntry,
      runId: params.runId,
      task: params.resume.recovery ? expected.task : params.task,
      expected,
      recoveryAttempt: params.resume.recovery?.attempt,
      onPublished: (entry: SubagentRunRecord) => {
        published = entry;
        params.resume.recovery?.onAdopted(entry);
        params.onAdopted?.(entry);
      },
      gatewayContextResolver: params.gatewayContextResolver,
      assertCurrent: () => {
        const currentSessionEntry = params.assertAdmissionCurrent();
        assertParentSubagentResumeCurrent({
          ...params,
          sessionId: params.getSessionId(),
          sessionLifecycleRevision: currentSessionEntry?.lifecycleRevision,
        });
      },
    };
    const adopted = params.resume.recovery?.failedInput
      ? await runtime.replaceSubagentRunAfterSteerCore({
          ...admission,
          previousRunId: expected.runId,
          nextRunId: params.runId,
          task: undefined,
          allowEndedSource: true,
          refreshCompletionAuthority: true,
        })
      : await runtime.adoptPausedSubagentRunForFollowUp(admission);
    if (!adopted || !published) {
      throw new Error("Paused task replacement was rejected; no continuation was started.");
    }
    assertParentSubagentResumeSuccessorCurrent(params.resume, params.runId, published);
    return published;
  };
}

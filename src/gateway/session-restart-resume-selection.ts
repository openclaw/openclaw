import { resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import {
  isAgentRunResetAbortReason,
  isAgentRunRestartAbortReason,
} from "../agents/run-termination.js";
import {
  matchesSubagentChildSessionIdentity,
  matchesSubagentChildSessionOwner,
} from "../agents/subagents/registry/subagent-child-owner-match.js";
import { isSubagentCompletionSourceId } from "../agents/subagents/registry/subagent-controller-inputs.js";
import { subagentRegistryLog } from "../agents/subagents/registry/subagent-registry-lifecycle-log.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  isSubagentRunLive,
  listLiveSubagentSessions,
  listYieldWaitingSessions,
  resolveRootSubagentRequester,
  restartSessionOwnerKey,
} from "../agents/subagents/registry/subagent-registry-read.js";
import { isRequesterSettleMemberReady } from "../agents/subagents/registry/subagent-run-liveness.js";
import { matchesRestartResumeWriter } from "../config/sessions/session-restart-resume-scope.js";
import { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { matchesSessionTranscriptRef } from "../config/sessions/transcript-store-identity.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getAgentRunContext,
  getAgentRunContextOwnership,
  hasAgentRunContextExecutionOwner,
  isCronOwnedRestartRun,
  listLiveAgentRunIds,
} from "../infra/agent-run-registry.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import { isCompletionReportInputProvenance } from "../sessions/input-provenance.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { getRpcSourceForSignal } from "../sessions/session-controller.rpc-sources.js";
import {
  activeSessionOperations,
  getOperationBackendRunIds,
  hasCommittedReplyOperationOutcome,
  hasReplyOperationExecutionStarted,
} from "../sessions/session-controller.state.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { resolveExplicitIncognitoAgentSqliteTarget } from "../state/openclaw-agent-db.paths.js";
import { captureSessionRestartSource } from "./session-restart-requester-source.js";
import type { createRestartResumeSummary } from "./session-restart-resume-log.js";

type IndependentExecution = {
  runId: string;
  context: NonNullable<ReturnType<typeof getAgentRunContext>>;
  ownership: ReturnType<typeof getAgentRunContextOwnership>;
  child: ReturnType<typeof subagentRuns.get>;
};

export type SessionIdentity = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId?: string;
  needsResume: boolean;
  sourceRunId?: string;
  traceparent?: string;
  scheduledAutomation?: boolean;
  parked?: boolean;
  liveChild?: boolean;
  directChat?: boolean;
  interruptedOperation?: ReplyOperation;
  chatRecorder?: UserTurnTranscriptRecorder;
  independentRuns?: Map<string, IndependentExecution>;
  completionInput?: true;
  operatorSource?: NonNullable<InternalSessionEntry["resumeAfterRestart"]>["operatorSource"];
  sourcePolicy?: unknown;
  answerInChat?: boolean;
};

export function resolveRestartSelectionForWrite(
  session: SessionIdentity,
  entry: InternalSessionEntry,
): SessionIdentity {
  const operation = session.interruptedOperation;
  if (!operation) {
    return session;
  }
  if (!isAgentRunResetAbortReason(operation.abortSignal.reason)) {
    const recorder = session.chatRecorder;
    if (
      recorder &&
      !entry.lifecycleRunId &&
      !entry.resumeAfterRestart &&
      !session.liveChild &&
      !session.independentRuns?.size &&
      !hasReplyOperationExecutionStarted(operation) &&
      !getOperationBackendRunIds(operation)?.size &&
      recorder.getPendingInputMessage?.() &&
      !recorder.isPendingInputConsumed?.() &&
      !recorder.hasPersisted()
    ) {
      return { ...session, needsResume: false };
    }
    return session;
  }
  const writer = entry.activeWriterRunId;
  const selected = writer ? session.independentRuns?.get(writer) : undefined;
  if (
    !writer ||
    !selected ||
    !matchesRestartResumeWriter(entry, Boolean(selected.child)) ||
    getAgentRunContext(writer) !== selected.context ||
    getAgentRunContextOwnership(writer) !== selected.ownership ||
    !matchesSessionTranscriptRef(selected.context, session.sessionKey, entry.sessionId) ||
    selected.context.agentId !== session.agentId ||
    isCronOwnedRestartRun(selected.context) ||
    !hasAgentRunContextExecutionOwner(writer) ||
    getOperationBackendRunIds(operation)?.has(writer)
  ) {
    return { ...session, needsResume: false };
  }
  const child = selected.child;
  if (
    child &&
    (!isSubagentRunLive(child) ||
      subagentRuns.isCompletionAuthorityRetired(child) ||
      !matchesSubagentChildSessionOwner(child, session.sessionKey, session.agentId) ||
      !matchesSubagentChildSessionIdentity(child, entry))
  ) {
    return { ...session, needsResume: false };
  }
  return {
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    sessionId: session.sessionId,
    storePath: session.storePath,
    needsResume: session.needsResume,
    sourceRunId: writer,
    traceparent: selected.context.harnessTraceparent,
    liveChild: Boolean(child),
    operatorSource: child?.requesterOperatorSource,
  };
}

export async function selectLiveRestartResumeSessions(
  cfg: OpenClawConfig,
  summary: ReturnType<typeof createRestartResumeSummary>,
): Promise<Map<string, SessionIdentity>> {
  const sessions = new Map<string, SessionIdentity>();
  const independentRoots = new Set<string>();
  const promotedChildRuns = new Map<string, Set<string>>();
  const chatRoots = new Set<string>();
  const inputs: Array<
    Partial<SessionIdentity> & { sessionKey: string; independentRun?: IndependentExecution }
  > = [];
  const add = (input: (typeof inputs)[number]) => inputs.push(input);
  const liveChildren = [...listLiveSubagentSessions()];
  const select = async (input: (typeof inputs)[number]) => {
    const inputAgentId =
      input.agentId ??
      parseAgentSessionKey(input.sessionKey)?.agentId ??
      resolveDefaultAgentId(cfg);
    const start = chatRef({
      agentId: inputAgentId,
      sessionKey: input.sessionKey,
      storePath: await preparePhysicalSessionStorePath(
        { agentId: inputAgentId, sessionKey: input.sessionKey, storePath: input.storePath },
        cfg,
      ),
    });
    const liveChildRow = liveChildren.find(
      (child) => child.sessionKey === input.sessionKey && child.agentId === inputAgentId,
    );
    const liveChild = liveChildRow !== undefined || input.liveChild === true;
    const root: Awaited<ReturnType<typeof resolveRootSubagentRequester>> =
      input.parked || input.directChat || liveChild
        ? start
        : await resolveRootSubagentRequester(start, cfg, chatRoots);
    const { agentId, storePath } = root;
    const skip =
      (resolveExplicitIncognitoAgentSqliteTarget(storePath, { agentId })
        ? "incognito"
        : undefined) ?? restartResumeSkipReason(root.sessionKey);
    if (skip && !(skip === "subagent" && (input.parked || liveChild))) {
      summary.record(agentId, root.sessionKey, skip);
      return;
    }
    const key = restartSessionOwnerKey(root);
    if (input.directChat) {
      chatRoots.add(key);
    }
    const existing = sessions.get(key);
    const independentSource = root === start && input.interruptedOperation !== undefined;
    const operatorSource =
      liveChildRow?.operatorSource ??
      (root === start
        ? input.interruptedOperation && input.needsResume === false
          ? undefined
          : input.operatorSource
        : root.operatorSource);
    if (!existing) {
      summary.record(agentId, root.sessionKey, "persistence-incomplete");
      sessions.set(key, {
        agentId,
        storePath,
        sessionKey: root.sessionKey,
        sessionId: root === start ? input.sessionId : undefined,
        sourceRunId: root === start ? input.sourceRunId : undefined,
        needsResume: input.needsResume !== false,
        scheduledAutomation: root === start && input.scheduledAutomation,
        parked: input.parked,
        liveChild,
        directChat: input.directChat,
        operatorSource,
      });
    } else {
      existing.scheduledAutomation ||= root === start && input.scheduledAutomation;
      existing.needsResume =
        !existing.scheduledAutomation &&
        (existing.needsResume || (!input.parked && input.needsResume !== false));
      if (root === start) {
        existing.sessionId ??= input.sessionId;
        existing.liveChild ||= liveChild;
        existing.sourceRunId ??= input.sourceRunId;
        existing.operatorSource ??= operatorSource;
      }
    }
    const selected = sessions.get(key)!;
    if (
      root === start &&
      input.independentRun &&
      selected.sessionId &&
      matchesSessionTranscriptRef(input, selected.sessionKey, selected.sessionId)
    ) {
      (selected.independentRuns ??= new Map()).set(
        input.independentRun.runId,
        input.independentRun,
      );
    }
    if (
      independentSource &&
      isAgentRunResetAbortReason(input.interruptedOperation?.abortSignal.reason)
    ) {
      selected.interruptedOperation ??= input.interruptedOperation;
    }
    if (independentSource && input.needsResume !== false) {
      selected.operatorSource = operatorSource;
      selected.sourcePolicy = input.sourcePolicy;
      selected.answerInChat = input.answerInChat;
      selected.interruptedOperation = input.interruptedOperation;
      selected.chatRecorder = input.chatRecorder;
      selected.completionInput = input.completionInput;
      independentRoots.add(key);
    } else if (!independentRoots.has(key) && root.sourceChildRunId) {
      const children = promotedChildRuns.get(key) ?? new Set<string>();
      children.add(root.sourceChildRunId);
      promotedChildRuns.set(key, children);
      selected.operatorSource =
        children.size === 1 ? operatorSource : { kind: "unavailable", reason: "no-source" };
    }
  };
  const resetRunIds = new Set<string>();
  for (const operation of activeSessionOperations()) {
    const reset = isAgentRunResetAbortReason(operation.abortSignal.reason);
    if (reset) {
      for (const runId of getOperationBackendRunIds(operation) ?? []) {
        resetRunIds.add(runId);
      }
    }
    const restartAborted = isAgentRunRestartAbortReason(operation.abortSignal.reason);
    if (operation.abortSignal.aborted && !restartAborted && !reset) {
      summary.record(
        operation.agentId ??
          parseAgentSessionKey(operation.key)?.agentId ??
          resolveDefaultAgentId(cfg),
        operation.key,
        "already-aborted",
      );
      continue;
    }
    const { target, mailbox } = getSessionControllerEntryForOperation(operation);
    const claim = mailbox?.claim?.operation === operation ? mailbox.claim : undefined;
    const input = claim?.inputs[0];
    const source = claim?.sources[0]?.run;
    const provenance = source?.inputProvenance;
    const chatInputRunId =
      input?.protocolRunId &&
      getRpcSourceForSignal(input.protocolRunId, input.abortSignal)?.adapter.kind === "chat-send" &&
      (!provenance || provenance.kind === "external_user")
        ? input.protocolRunId
        : undefined;
    const sourceRunId =
      claim?.inputs.length === 1 && claim.sources.length <= 1 && !claim.releaseRequested
        ? chatInputRunId
        : undefined;
    const scheduledAutomation =
      claim?.sources.some((item) => item.run.scheduledAutomation) &&
      !readReplyOperationAcceptedUserReply(operation);
    const needsResume =
      !scheduledAutomation &&
      !reset &&
      (!operation.result || restartAborted) &&
      !hasCommittedReplyOperationOutcome(operation);
    const childRun = getLatestLiveSubagentRunByChildSessionKey(operation.key);
    const directChat =
      parseAgentSessionKey(operation.key)?.rest.startsWith("dashboard:") &&
      (chatInputRunId || (needsResume && (!childRun || isRequesterSettleMemberReady(childRun))));
    add({
      sessionKey: operation.key,
      agentId: operation.agentId,
      sessionId: operation.sessionId,
      storePath: target?.physicalStorePath ?? target?.storeScope,
      ...captureSessionRestartSource(operation),
      sourceRunId,
      chatRecorder: sourceRunId ? claim?.sources[0]?.userTurnTranscriptRecorder : undefined,
      interruptedOperation: operation,
      ...(input?.continuationCaller ||
      isSubagentCompletionSourceId(input?.sourceTurnId) ||
      isCompletionReportInputProvenance(provenance)
        ? { completionInput: true as const }
        : {}),
      directChat: Boolean(directChat),
      answerInChat: input && claim?.inputs.every((item) => item.sourceAdapter?.answerInChat),
      scheduledAutomation,
      needsResume,
    });
  }
  const liveSources = new Map<string, string | null>();
  const sourceKey = (agentId: string, sessionKey: string, sessionId: string) =>
    JSON.stringify([agentId, sessionKey, sessionId]);
  for (const runId of listLiveAgentRunIds()) {
    if (resetRunIds.has(runId) || !hasAgentRunContextExecutionOwner(runId)) {
      continue;
    }
    const run = getAgentRunContext(runId);
    if (run?.agentId && run.sessionKey && run.sessionId) {
      const key = sourceKey(run.agentId, run.sessionKey, run.sessionId);
      liveSources.set(key, liveSources.has(key) ? null : runId);
    }
    if (findSessionControllerOperationByRunId(runId)) {
      continue;
    }
    if (run?.sessionKey && !isCronOwnedRestartRun(run)) {
      add({
        sessionKey: run.sessionKey,
        agentId: run.agentId,
        sessionId: run.sessionId,
        independentRun: {
          runId,
          context: run,
          ownership: getAgentRunContextOwnership(runId),
          child: subagentRuns.get(runId),
        },
      });
    }
  }
  inputs.push(...liveChildren, ...listYieldWaitingSessions());
  for (const input of inputs.toSorted(
    (a, b) => Number(Boolean(b.directChat)) - Number(Boolean(a.directChat)),
  )) {
    await select(input).catch((error: unknown) => {
      subagentRegistryLog.warn("failed to resolve live subagent restart ancestry", {
        sessionKey: input.sessionKey,
        error,
      });
    });
  }
  for (const session of sessions.values()) {
    if (session.sessionId) {
      session.sourceRunId =
        liveSources.get(sourceKey(session.agentId, session.sessionKey, session.sessionId)) ??
        session.sourceRunId;
    }
    if (session.sourceRunId) {
      session.traceparent = getAgentRunContext(session.sourceRunId)?.harnessTraceparent;
    }
  }
  return sessions;
}

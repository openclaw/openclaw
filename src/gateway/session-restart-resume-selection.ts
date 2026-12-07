import { resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import { isAgentRunRestartAbortReason } from "../agents/run-termination.js";
import { isSubagentCompletionSourceId } from "../agents/subagents/registry/subagent-controller-inputs.js";
import { subagentRegistryLog } from "../agents/subagents/registry/subagent-registry-lifecycle-log.js";
import {
  listLiveSubagentSessions,
  listYieldWaitingSessions,
  resolveRootSubagentRequester,
  restartSessionOwnerKey,
} from "../agents/subagents/registry/subagent-registry-read.js";
import { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getAgentRunContext,
  hasAgentRunContextExecutionOwner,
  isCronOwnedRestartRun,
  listLiveAgentRunIds,
} from "../infra/agent-run-registry.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isCompletionReportInputProvenance } from "../sessions/input-provenance.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { getRpcSourceForSignal } from "../sessions/session-controller.rpc-sources.js";
import {
  activeSessionOperations,
  hasCommittedReplyOperationOutcome,
} from "../sessions/session-controller.state.js";
import { resolveExplicitIncognitoAgentSqliteTarget } from "../state/openclaw-agent-db.paths.js";
import { captureSessionRestartOperatorSource } from "./session-restart-requester-source.js";
import type { createRestartResumeSummary } from "./session-restart-resume-log.js";

export type SessionIdentity = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId?: string;
  needsResume: boolean;
  sourceRunId?: string;
  scheduledAutomation?: boolean;
  parked?: boolean;
  /** A running native child resumes itself instead of promoting its root. */
  liveChild?: boolean;
  directChat?: boolean;
  /** The live root owns its captured requester, even before a backend run starts. */
  interruptedOperation?: ReplyOperation;
  /** Registry-owned completion preparation is not a later yielded root's requester. */
  completionInput?: true;
  operatorSource?: NonNullable<InternalSessionEntry["resumeAfterRestart"]>["operatorSource"];
};

/** Select live work by its execution owner before shutdown aborts those owners. */
export async function selectLiveRestartResumeSessions(
  cfg: OpenClawConfig,
  summary: ReturnType<typeof createRestartResumeSummary>,
): Promise<Map<string, SessionIdentity>> {
  const sessions = new Map<string, SessionIdentity>();
  const independentRoots = new Set<string>();
  const promotedChildRuns = new Map<string, Set<string>>();
  const chatRoots = new Set<string>();
  const inputs: Array<Partial<SessionIdentity> & { sessionKey: string }> = [];
  const add = (input: (typeof inputs)[number]) => inputs.push(input);
  const liveChildren = [...listLiveSubagentSessions()];
  const select = async (input: (typeof inputs)[number]) => {
    const inputAgentId =
      input.agentId ??
      parseAgentSessionKey(input.sessionKey)?.agentId ??
      resolveDefaultAgentId(cfg);
    const start = {
      agentId: inputAgentId,
      sessionKey: input.sessionKey,
      storePath: await preparePhysicalSessionStorePath(
        { agentId: inputAgentId, sessionKey: input.sessionKey, storePath: input.storePath },
        cfg,
      ),
    };
    // A running child resumes itself; admission refuses it if its requester source was not saved.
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
    if (independentSource && input.needsResume !== false) {
      selected.operatorSource = operatorSource;
      selected.interruptedOperation = input.interruptedOperation;
      selected.completionInput = input.completionInput;
      independentRoots.add(key);
    } else if (!independentRoots.has(key) && root.sourceChildRunId) {
      const children = promotedChildRuns.get(key) ?? new Set<string>();
      children.add(root.sourceChildRunId);
      promotedChildRuns.set(key, children);
      // Duplicate sightings name one child. A generic root input cannot choose among
      // distinct children, which may have different requesters.
      selected.operatorSource =
        children.size === 1 ? operatorSource : { kind: "unavailable", reason: "no-source" };
    }
  };
  for (const operation of activeSessionOperations()) {
    const restartAborted = isAgentRunRestartAbortReason(operation.abortSignal.reason);
    if (operation.abortSignal.aborted && !restartAborted) {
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
    // A new chat input owns its turn, even if the dashboard was originally a child.
    // A steer into a delegated operation is not its originating input.
    const directChat =
      parseAgentSessionKey(operation.key)?.rest.startsWith("dashboard:") &&
      (chatInputRunId ||
        (source?.internalEventExecution &&
          provenance?.kind === "internal_system" &&
          provenance.sourceTool === "restart"));
    // Cron owns interrupted occurrences, including those targeting an ordinary conversation.
    const scheduledAutomation =
      claim?.sources.some((item) => item.run.scheduledAutomation) &&
      !readReplyOperationAcceptedUserReply(operation);
    add({
      sessionKey: operation.key,
      agentId: operation.agentId,
      sessionId: operation.sessionId,
      storePath: target?.physicalStorePath ?? target?.storeScope,
      operatorSource: captureSessionRestartOperatorSource(operation),
      // Before the backend registers, the single chat input can already own the
      // durable lifecycle. Save its ID so a late terminal write keeps its requester.
      sourceRunId:
        claim?.inputs.length === 1 && claim.sources.length <= 1 && !claim.releaseRequested
          ? chatInputRunId
          : undefined,
      interruptedOperation: operation,
      ...(input?.continuationCaller ||
      isSubagentCompletionSourceId(input?.sourceTurnId) ||
      isCompletionReportInputProvenance(provenance)
        ? { completionInput: true as const }
        : {}),
      directChat: Boolean(directChat),
      scheduledAutomation,
      // Completed replies can retain execution custody only to settle workspace uploads.
      needsResume:
        !scheduledAutomation &&
        (!operation.result || restartAborted) &&
        !hasCommittedReplyOperationOutcome(operation),
    });
  }
  const liveSources = new Map<string, string | null>();
  const sourceKey = (agentId: string, sessionKey: string, sessionId: string) =>
    JSON.stringify([agentId, sessionKey, sessionId]);
  for (const runId of listLiveAgentRunIds()) {
    if (!hasAgentRunContextExecutionOwner(runId)) {
      continue;
    }
    const run = getAgentRunContext(runId);
    if (run?.agentId && run.sessionKey && run.sessionId) {
      // Several executions can share one incarnation. A shutdown snapshot cannot choose among them.
      const key = sourceKey(run.agentId, run.sessionKey, run.sessionId);
      liveSources.set(key, liveSources.has(key) ? null : runId);
    }
    if (findSessionControllerOperationByRunId(runId)) {
      continue;
    }
    if (run?.sessionKey && !isCronOwnedRestartRun(run)) {
      add({ sessionKey: run.sessionKey, agentId: run.agentId, sessionId: run.sessionId });
    }
  }
  inputs.push(...liveChildren, ...listYieldWaitingSessions());
  // Register independent owners with their original custody before resolving delegated edges.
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
    // A promoted child has no requester incarnation of its own and cannot donate its tool receipts.
    if (session.sessionId) {
      session.sourceRunId =
        liveSources.get(sourceKey(session.agentId, session.sessionKey, session.sessionId)) ??
        session.sourceRunId;
    }
  }
  return sessions;
}

import { isDeepStrictEqual } from "node:util";
import { resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import { isAgentRunRestartAbortReason } from "../agents/run-termination.js";
import { subagentRegistryLog } from "../agents/subagents/registry/subagent-registry-lifecycle-log.js";
import {
  listLiveSubagentSessions,
  listYieldWaitingSessions,
  resolveRootSubagentRequester,
  restartSessionOwnerKey,
  type SubagentRunRecord,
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
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import type { createRestartResumeSummary } from "./session-restart-resume-log.js";

/** Capture the interrupted execution's source, never a later steering participant. */
function captureSessionRestartOperatorSource(
  operation: ReplyOperation,
): QueuedOperatorRecoverySource | undefined {
  try {
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return captureQueuedOperatorRecoverySource(requester.operatorAuthority);
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    const sources =
      claim?.operation === operation && !claim.released && !claim.releaseRequested
        ? claim.sources
        : [];
    return sources.length > 1
      ? { kind: "unavailable" }
      : captureQueuedOperatorRecoverySource(sources[0]?.operatorAuthority);
  } catch {
    // A failed known source cannot fall back to the session principal.
    return { kind: "unavailable" };
  }
}

export type SessionIdentity = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId?: string;
  needsResume: boolean;
  sourceInputId?: string;
  sourceRunId?: string;
  scheduledAutomation?: boolean;
  parked?: boolean;
  parkedRequesterRuns?: SubagentRunRecord[];
  independentOperatorSource?: boolean;
  directChat?: boolean;
  operatorSource?: NonNullable<InternalSessionEntry["resumeAfterRestart"]>["operatorSource"];
};

/** Select live work by its execution owner before shutdown aborts those owners. */
export async function selectLiveRestartResumeSessions(
  cfg: OpenClawConfig,
  summary: ReturnType<typeof createRestartResumeSummary>,
): Promise<Map<string, SessionIdentity>> {
  const sessions = new Map<string, SessionIdentity>();
  const chatRoots = new Set<string>();
  type Input = Partial<SessionIdentity> & {
    sessionKey: string;
    runId?: string;
    parkedRequesterRun?: SubagentRunRecord;
  };
  const inputs: Input[] = [];
  const operationInputs = new Map<ReplyOperation, Input>();
  const sources = new Map<
    string,
    { independent: boolean; source: QueuedOperatorRecoverySource | undefined; inputId?: string }
  >();
  const add = (input: Input) => inputs.push(input);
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
    const { root, delegatedSource } =
      input.parked || input.directChat
        ? { root: start }
        : await resolveRootSubagentRequester(start, cfg, chatRoots, input.runId);
    const { agentId, storePath } = root;
    const skip =
      (resolveExplicitIncognitoAgentSqliteTarget(storePath, { agentId })
        ? "incognito"
        : undefined) ?? restartResumeSkipReason(root.sessionKey);
    if (skip && !(skip === "subagent" && input.parked)) {
      summary.record(agentId, root.sessionKey, skip);
      return;
    }
    const key = restartSessionOwnerKey(root);
    if (input.directChat) {
      chatRoots.add(key);
    }
    if (!input.parked && input.needsResume !== false && !input.scheduledAutomation) {
      const source = input.operatorSource ?? delegatedSource;
      const independent = root === start;
      const previous = sources.get(key);
      if (!previous || (independent && !previous.independent)) {
        sources.set(key, {
          independent,
          source,
          inputId: independent ? input.sourceInputId : undefined,
        });
      } else if (
        independent === previous.independent &&
        !isDeepStrictEqual(previous.source, source)
      ) {
        // One recovery input cannot choose between differently owned unfinished work.
        previous.source = { kind: "unavailable" };
        previous.inputId = undefined;
      }
    }
    const existing = sessions.get(key);
    if (!existing) {
      summary.record(agentId, root.sessionKey, "persistence-incomplete");
      sessions.set(key, {
        agentId,
        storePath,
        sessionKey: root.sessionKey,
        sessionId: root === start ? input.sessionId : undefined,
        needsResume: input.needsResume !== false,
        scheduledAutomation: root === start && input.scheduledAutomation,
        parked: input.parked,
        directChat: input.directChat,
      });
    } else {
      existing.scheduledAutomation ||= root === start && input.scheduledAutomation;
      existing.needsResume =
        !existing.scheduledAutomation &&
        (existing.needsResume || (!input.parked && input.needsResume !== false));
      if (root === start) {
        existing.sessionId ??= input.sessionId;
      }
    }
    if (input.parked) {
      const selected = sessions.get(key)!;
      selected.parkedRequesterRuns ??= [];
      if (input.parkedRequesterRun) {
        selected.parkedRequesterRuns.push(input.parkedRequesterRun);
      }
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
    // A new chat input owns its turn, even if the dashboard was originally a child.
    // A steer into a delegated operation is not its originating input.
    const directChat =
      parseAgentSessionKey(operation.key)?.rest.startsWith("dashboard:") &&
      ((input?.protocolRunId &&
        getRpcSourceForSignal(input.protocolRunId, input.abortSignal)?.adapter.kind ===
          "chat-send" &&
        (!provenance || provenance.kind === "external_user")) ||
        (source?.internalEventExecution &&
          provenance?.kind === "internal_system" &&
          provenance.sourceTool === "restart"));
    // Cron owns interrupted occurrences, including those targeting an ordinary conversation.
    const scheduledAutomation =
      claim?.sources.some((item) => item.run.scheduledAutomation) &&
      !readReplyOperationAcceptedUserReply(operation);
    const captured: Input = {
      sessionKey: operation.key,
      agentId: operation.agentId,
      sessionId: operation.sessionId,
      storePath: target?.physicalStorePath ?? target?.storeScope,
      operatorSource: captureSessionRestartOperatorSource(operation),
      sourceInputId:
        claim && !claim.released && !claim.releaseRequested && claim.inputs.length === 1
          ? input?.protocolRunId
          : undefined,
      directChat: Boolean(directChat),
      scheduledAutomation,
      // Completed replies can retain execution custody only to settle workspace uploads.
      needsResume:
        !scheduledAutomation &&
        (!operation.result || restartAborted) &&
        !hasCommittedReplyOperationOutcome(operation),
    };
    operationInputs.set(operation, captured);
    add(captured);
  }
  const delegatedRuns = new Map(
    [...listLiveSubagentSessions()].map((input) => [input.runId, input]),
  );
  for (const input of delegatedRuns.values()) {
    const operation = findSessionControllerOperationByRunId(input.runId);
    const captured = operation && operationInputs.get(operation);
    if (captured) {
      captured.runId ??= input.runId;
    } else {
      add(input);
    }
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
    if (delegatedRuns.has(runId) || findSessionControllerOperationByRunId(runId)) {
      continue;
    }
    if (run?.sessionKey && !isCronOwnedRestartRun(run)) {
      add({ runId, sessionKey: run.sessionKey, agentId: run.agentId, sessionId: run.sessionId });
    }
  }
  inputs.push(...listYieldWaitingSessions());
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
    const selectedSource = sources.get(restartSessionOwnerKey(session));
    session.operatorSource = selectedSource?.source;
    session.sourceInputId = selectedSource?.inputId;
    session.independentOperatorSource = selectedSource?.independent;
    // A promoted child has no requester incarnation of its own and cannot donate its tool receipts.
    if (session.sessionId) {
      session.sourceRunId =
        liveSources.get(sourceKey(session.agentId, session.sessionKey, session.sessionId)) ??
        undefined;
    }
  }
  return sessions;
}

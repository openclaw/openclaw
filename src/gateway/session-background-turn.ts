import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import {
  applySessionEntryReplacements,
  patchSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { sessionEntryViewPrecondition } from "../config/sessions/session-entry-view.js";
import { sessionEntryCommitGuardOptions } from "../config/sessions/session-source-authority.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry-state.js";
import {
  getAgentRunContext,
  hasLiveAgentRunContext,
  isCronOwnedRestartRun,
  listAgentRunsForSession,
} from "../infra/agent-run-registry.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { deriveTaskSessionTitle } from "./derive-goal-session-title.js";
import type { ChatRunState } from "./server-chat-state.js";
import type { CreatedGatewaySession } from "./session-create-service.types.js";
import {
  hasOutstandingWorkflowResult,
  workflowDeliveryState,
} from "./session-lifecycle-projection.js";
import { resolveSessionStoreKey } from "./session-store-key.js";

export type BackgroundTurn = {
  executionRunId?: string;
  runId: string;
  sessionKey: string;
};

export function hasBackgroundTurnOwner(entry: SessionEntry) {
  const route = entry.$backgroundTurn;
  const running =
    route && (route.endedAt === undefined || workflowDeliveryState(route) === "pending");
  return Boolean(entry.spawnedBy || running || entry.completionOwnerSessionKey);
}

export function findBackgroundableTurn(
  cfg: OpenClawConfig,
  requestedKey: string,
  runId: string,
  sessionId?: string,
  chatRuns?: ChatRunState,
): BackgroundTurn | undefined {
  const sessionKey = resolveSessionStoreKey({ cfg, sessionKey: requestedKey });
  const executionRunId = chatRuns
    ? (listAgentRunsForSession({ sessionKey, anySessionId: true }).find(({ runId: id }) => {
        const link = chatRuns.registry.peek(id);
        return (
          link?.sessionKey === sessionKey && matchesPersistedClientRunId(link.clientRunId, runId)
        );
      })?.runId ?? runId)
    : runId;
  const run = getAgentRunContext(executionRunId);
  if (
    run?.sessionKey !== sessionKey ||
    (sessionId &&
      run.sessionId &&
      !isSameSessionOccurrence({ sessionId }, { sessionId: run.sessionId })) ||
    !hasLiveAgentRunContext(executionRunId) ||
    run.projectSessionActive === false ||
    run.projectSessionLifecycle === false ||
    run.isControlUiVisible !== true ||
    run.replyOwnedByPeerSession ||
    run.sessionEventScheduledOrigin ||
    isCronOwnedRestartRun(run) ||
    getSubagentRunByRunId(executionRunId)
  ) {
    return undefined;
  }
  return {
    runId,
    ...(!matchesPersistedClientRunId(executionRunId, runId) ? { executionRunId } : {}),
    sessionKey,
  };
}

export async function bindWorkflowResult(params: {
  turn: BackgroundTurn;
  cfg: OpenClawConfig;
  copy: CreatedGatewaySession;
  assertCurrent: () => void;
  chatRuns?: ChatRunState;
}) {
  const { turn, cfg, copy, assertCurrent } = params;
  const origin = copy.entry.forkSource;
  if (!origin || origin.sessionKey !== turn.sessionKey || turn.sessionKey === copy.key) {
    throw new Error("The copy belongs to another conversation.");
  }
  const assertLive = () => {
    assertCurrent();
    const live = findBackgroundableTurn(
      cfg,
      turn.sessionKey,
      turn.runId,
      origin.sessionId,
      params.chatRuns,
    );
    if (
      !live ||
      !matchesPersistedClientRunId(
        live.executionRunId ?? live.runId,
        turn.executionRunId ?? turn.runId,
      )
    ) {
      throw new Error("The request is no longer running.");
    }
  };
  assertLive();
  const { findTranscriptEvent } = await import("../config/sessions/session-transcript-match.js");
  const { readTranscriptEventMessage } =
    await import("../config/sessions/session-accessor.sqlite-read.js");
  const { projectSessionDisplayMessage } = await import("./session-display-projection.js");
  const scope = { agentId: copy.agentId, storePath: copy.storePath, sessionKey: turn.sessionKey };
  const executionRunId = turn.executionRunId ?? turn.runId;
  const link = params.chatRuns?.registry.peek(executionRunId);
  const clientRunId = link?.sessionKey === turn.sessionKey ? link.clientRunId : turn.runId;
  const readInput = (id: string) =>
    findTranscriptEvent(
      { ...scope, sessionId: origin.sessionId },
      { kind: "idempotency", key: buildRunUserTurnIdempotencyKey(id) },
      undefined,
      "background-result",
    );
  const [entry, input] = await Promise.all([
    readSessionEntryReadOnlyInWorker({ ...scope, readConsistency: "latest" }, assertLive),
    readInput(clientRunId)
      .then((found) =>
        found || clientRunId === executionRunId ? found : readInput(executionRunId),
      )
      .catch(() => undefined),
  ]);
  assertLive();
  const message = input && readTranscriptEventMessage(input.event);
  const request =
    message?.role === "user" &&
    (!message.provenance || normalizeInputProvenance(message.provenance)?.kind === "external_user")
      ? deriveTaskSessionTitle(
          projectSessionDisplayMessage(message, { flattenMarkdown: true })?.text ?? "",
        )
      : undefined;
  const prior = entry?.$backgroundTurn;
  const previousCopy = hasOutstandingWorkflowResult(prior) ? prior?.key : undefined;
  return applySessionEntryReplacements({
    agentId: copy.agentId,
    storePath: copy.storePath,
    sessionKeys: [turn.sessionKey, copy.key, ...(previousCopy ? [previousCopy] : [])],
    requireWriteSuccess: true,
    assertCommitAllowed: assertLive,
    update(entries) {
      const source = entries.find((item) => item.sessionKey === turn.sessionKey)?.entry;
      const target = entries.find((item) => item.sessionKey === copy.key)?.entry;
      if (
        !source ||
        !target ||
        !copy.isNew ||
        !isSameSessionOccurrence({ sessionId: source.sessionId }, origin) ||
        (source.lastRunId && matchesPersistedClientRunId(source.lastRunId, turn.runId)) ||
        hasBackgroundTurnOwner(source) ||
        !isSameSessionOccurrence(copy.entry, target) ||
        target.forkSource?.sessionKey !== turn.sessionKey ||
        !isSameSessionOccurrence(target.forkSource, origin)
      ) {
        throw new Error("The request or copy changed.");
      }
      const replacements = [{ sessionKey: turn.sessionKey, entry: source }];
      const former = source.$backgroundTurn;
      if (former && hasOutstandingWorkflowResult(former)) {
        if (previousCopy !== former.key) {
          throw new Error("The previous task changed.");
        }
        const previous = entries.find((item) => item.sessionKey === previousCopy)?.entry;
        if (
          previous &&
          isSameSessionOccurrence(previous, former) &&
          previous.forkSource?.sessionKey === turn.sessionKey &&
          isSameSessionOccurrence(previous.forkSource, { sessionId: former.sourceId })
        ) {
          replacements.push({
            sessionKey: previousCopy,
            entry: {
              ...previous,
              $workflowResultUnavailable:
                former.delivery === "waiting"
                  ? { runId: former.runId, executionRunId: former.executionRunId }
                  : true,
            },
          });
        }
      }
      source.$backgroundTurn = {
        runId: turn.runId,
        sourceId: source.sessionId,
        request,
        executionRunId: turn.executionRunId,
        key: copy.key,
        sessionId: target.sessionId,
        lifecycleRevision: target.lifecycleRevision,
      };
      return {
        result: turn.runId,
        replacements,
      };
    },
  });
}

export async function saveWorkflowResult(
  destination: NonNullable<SessionEntry["$backgroundTurn"]>,
  agentId: string,
  storePath: string,
  result: string | { interrupted: string } | { notice: string } | undefined,
  sourceKey: string,
  assertCurrent?: () => void,
) {
  const { appendExactAssistantMessageToSessionTranscript } =
    await import("../config/sessions/transcript.runtime.js");
  const { prepareBackgroundResultMessage } =
    await import("../sessions/background-session-result.js");
  const target = { sessionKey: destination.key, agentId, storePath };
  const { findTranscriptEvent } = await import("../config/sessions/session-transcript-match.js");
  const { readTranscriptEventMessage } =
    await import("../config/sessions/session-accessor.sqlite-read.js");
  const idempotencyKey = "workflow-result:" + destination.runId;
  const isReply = typeof result !== "object";
  let text = isReply ? result : "interrupted" in result ? result.interrupted : result.notice;
  if (isReply) {
    const { extractStoredAssistantText } = await import("../agents/tools/chat-history-text.js");
    const scope = { agentId, storePath, sessionKey: sourceKey, sessionId: destination.sourceId };
    if (!text) {
      await waitForSessionTranscriptProjection(scope);
    }
    const source = await findTranscriptEvent(
      scope,
      { kind: "visible-final", runId: destination.executionRunId ?? destination.runId },
      undefined,
      "background-result",
    ).catch((error: unknown) => {
      if (!text) {
        throw error;
      }
      return undefined;
    });
    if (source) {
      text = extractStoredAssistantText(readTranscriptEventMessage(source.event)) ?? text;
    }
  }
  if (!text) {
    return {
      ok: false as const,
      code: "pending" as const,
      reason: "No visible reply was saved.",
    };
  }
  const prepared = await prepareBackgroundResultMessage(
    { ...target, sessionId: destination.sessionId },
    {
      text,
      idempotencyKey,
      provenance: { kind: "session", sessionKey: sourceKey },
      displayOnly: !isReply,
      stopReason: !isReply && "interrupted" in result ? "aborted" : "stop",
    },
  );
  if (!prepared.ok) {
    return { ...prepared, code: "unavailable" as const };
  }
  return appendExactAssistantMessageToSessionTranscript({
    ...target,
    ...sessionEntryViewPrecondition(destination),
    assertCurrent,
    message: prepared.message,
  });
}

export async function deliverWorkflowResult(...args: Parameters<typeof saveWorkflowResult>) {
  const [destination, agentId, storePath, result, sessionKey, assertCurrent] = args;
  let expected = destination.delivery;
  if (!expected) {
    return false;
  }
  const updateDelivery = (delivery: typeof destination.delivery) =>
    patchSessionEntryCore(
      { agentId, storePath, sessionKey },
      (entry) => {
        const route = entry.$backgroundTurn;
        if (
          !route ||
          !matchesPersistedClientRunId(route.runId, destination.runId) ||
          route.key !== destination.key ||
          !isSameSessionOccurrence(route, destination) ||
          !isSameSessionOccurrence(
            { sessionId: entry.sessionId },
            { sessionId: destination.sourceId },
          ) ||
          (typeof expected === "string"
            ? route.delivery !== expected
            : typeof route.delivery !== "object" ||
              route.delivery.pendingGeneration !== expected?.pendingGeneration)
        ) {
          return null;
        }
        return { $backgroundTurn: { ...route, delivery } };
      },
      {
        ...sessionEntryCommitGuardOptions(assertCurrent),
        preserveActivity: true,
        requireWriteSuccess: true,
        skipMaintenance: true,
      },
    );
  if (typeof expected === "string") {
    const claim = { pendingGeneration: getAgentRunLifecycleGeneration() };
    if (!(await updateDelivery(claim))) {
      return false;
    }
    expected = claim;
  }
  let delivery: typeof destination.delivery = typeof result === "object" ? "failed" : "waiting";
  try {
    const saved = await saveWorkflowResult(...args);
    if (saved.ok || saved.code === "session-rebound") {
      delivery = undefined;
    }
  } finally {
    await updateDelivery(delivery);
  }
  return true;
}

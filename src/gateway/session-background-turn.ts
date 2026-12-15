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
  listAgentRunsForSession,
} from "../infra/agent-run-registry.js";
import { WORKFLOW_RESULT_KEY_PREFIX } from "../shared/transcript-only-openclaw-assistant.js";
import { readRunWorkflowSkill } from "../skills/runtime/run-usage.js";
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
  skillName: string;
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
    getSubagentRunByRunId(executionRunId)
  ) {
    return undefined;
  }
  const skill = readRunWorkflowSkill(executionRunId);
  return skill
    ? {
        runId,
        ...(!matchesPersistedClientRunId(executionRunId, runId) ? { executionRunId } : {}),
        skillName: skill.name,
        sessionKey,
      }
    : undefined;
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
      throw new Error("The workflow is no longer running.");
    }
  };
  assertLive();
  const prior = (
    await readSessionEntryReadOnlyInWorker(
      {
        agentId: copy.agentId,
        storePath: copy.storePath,
        sessionKey: turn.sessionKey,
        readConsistency: "latest",
      },
      assertLive,
    )
  )?.$backgroundTurn;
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
        throw new Error("The workflow or copy changed.");
      }
      const replacements = [{ sessionKey: turn.sessionKey, entry: source }];
      const former = source.$backgroundTurn;
      if (former && hasOutstandingWorkflowResult(former)) {
        if (previousCopy !== former.key) {
          throw new Error("The previous workflow changed.");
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
        skillName: turn.skillName,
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
  const { buildBackgroundResultMessage } = await import("../sessions/background-session-result.js");
  const target = { sessionKey: destination.key, agentId, storePath };
  const { findTranscriptEvent } = await import("../config/sessions/session-transcript-match.js");
  const { readTranscriptEventMessage } =
    await import("../config/sessions/session-accessor.sqlite-read.js");
  const idempotencyKey = WORKFLOW_RESULT_KEY_PREFIX + destination.runId;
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
      reason: "No visible workflow reply was saved.",
    };
  }
  const append = (message: ReturnType<typeof buildBackgroundResultMessage>) =>
    appendExactAssistantMessageToSessionTranscript({
      ...target,
      ...sessionEntryViewPrecondition(destination),
      assertCurrent,
      message,
    });
  const message = {
    ...buildBackgroundResultMessage({
      ...target,
      sessionId: destination.sessionId,
      text,
      idempotencyKey,
      provenance: { kind: "session", sessionKey: sourceKey },
      displayOnly: !isReply,
      stopReason: !isReply && "interrupted" in result ? "aborted" : "stop",
    }),
    provenance: {
      kind: "inter_session" as const,
      sourceSessionKey: sourceKey,
      originSessionId: destination.sourceId,
    },
  };
  try {
    return await append(message);
  } catch (error) {
    if (
      !isReply ||
      !(error instanceof Error) ||
      error.name !== "TranscriptTurnAdmissionConflictError"
    ) {
      throw error;
    }
    const prior = await findTranscriptEvent(
      { ...target, sessionId: destination.sessionId },
      { kind: "idempotency", key: idempotencyKey },
      undefined,
      "background-result",
    );
    const stored = prior && readTranscriptEventMessage(prior.event);
    if (
      !stored ||
      stored.stopReason !== "stop" ||
      stored.openclawModelPlacement ===
        ("openclawModelPlacement" in message ? message.openclawModelPlacement : undefined)
    ) {
      throw error;
    }
    return append({
      ...message,
      excludeFromContext: stored.excludeFromContext === true ? true : undefined,
      openclawModelPlacement: stored.openclawModelPlacement === "pending" ? "pending" : undefined,
    });
  }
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
  let delivery: typeof destination.delivery = result === undefined ? "waiting" : "failed";
  try {
    const saved = await saveWorkflowResult(...args);
    if (saved.ok || saved.code === "session-rebound") {
      delivery = undefined;
    } else if (saved.code === "pending") {
      delivery = "waiting";
    }
  } finally {
    await updateDelivery(delivery);
  }
  return true;
}

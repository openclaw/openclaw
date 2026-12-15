import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { getRuntimeConfig } from "../config/io.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getAgentRunContext,
  hasLiveAgentRunContext,
  listAgentRunsForSession,
} from "../infra/agent-run-registry.js";
import { readRunWorkflowSkill } from "../skills/runtime/run-usage.js";
import type { ChatRunState } from "./server-chat-state.js";
import type { CreatedGatewaySession } from "./session-create-service.types.js";
import { resolveSessionStoreKey } from "./session-store-key.js";

export type BackgroundTurn = {
  executionRunId?: string;
  runId: string;
  skillName: string;
  sessionKey: string;
};

export function hasBackgroundTurnOwner(entry: SessionEntry) {
  const route = entry.$backgroundTurn;
  const running = route && route.endedAt === undefined;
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
  return applySessionEntryReplacements({
    agentId: copy.agentId,
    storePath: copy.storePath,
    sessionKeys: [turn.sessionKey, copy.key],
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
        replacements: [{ sessionKey: turn.sessionKey, entry: source }],
      };
    },
  });
}

export async function saveWorkflowResult(
  destination: NonNullable<SessionEntry["$backgroundTurn"]>,
  agentId: string,
  storePath: string,
  result: string | { interrupted: string } | { notice: string } | undefined,
  assertCurrent?: () => void,
  sourceKey?: string,
) {
  const { commitBackgroundResultToSession } =
    await import("../sessions/background-session-result.js");
  const target = {
    config: getRuntimeConfig(),
    sessionKey: destination.key,
    agentId,
    expectedTarget: {
      storePath,
      sessionId: destination.sessionId,
      lifecycleRevision: destination.lifecycleRevision,
    },
    idempotencyKey: "workflow-result:" + destination.runId,
    assertCurrent,
  };
  const isReply = typeof result !== "object";
  let text = isReply ? result : "interrupted" in result ? result.interrupted : result.notice;
  if (sourceKey && isReply) {
    const { findTranscriptEvent } = await import("../config/sessions/session-transcript-match.js");
    const { extractStoredAssistantText } = await import("../agents/tools/chat-history-text.js");
    const { readTranscriptEventMessage } =
      await import("../config/sessions/session-accessor.sqlite-read.js");
    const source = await findTranscriptEvent(
      { agentId, storePath, sessionKey: sourceKey, sessionId: destination.sourceId },
      { kind: "visible-final", runId: destination.executionRunId ?? destination.runId },
      undefined,
      "background-result",
    ).catch(() => undefined);
    if (source) {
      text = extractStoredAssistantText(readTranscriptEventMessage(source.event)) ?? text;
    }
  }
  if (!text) {
    return { ok: false, reason: "No visible workflow reply was saved." };
  }
  const saved = await commitBackgroundResultToSession({
    ...target,
    text,
    ...(sourceKey ? { provenance: { kind: "session" as const, sessionKey: sourceKey } } : {}),
    ...(isReply
      ? {}
      : {
          displayOnly: true as const,
          ...("interrupted" in result ? { stopReason: "aborted" as const } : {}),
        }),
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TranscriptTurnAdmissionConflictError") {
      throw error;
    }
    return undefined;
  });
  if (saved) {
    return saved;
  }
  return commitBackgroundResultToSession({
    ...target,
    displayOnly: true,
    text: "The workflow finished. Check the original chat for its outcome.",
  });
}

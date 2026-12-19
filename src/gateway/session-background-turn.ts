import { isDeepStrictEqual } from "node:util";
import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
import { resolveSessionStoreKey } from "./session-store-key.js";

export type BackgroundTurn = {
  executionRunId?: string;
  runId: string;
  sessionKey: string;
};

export function hasBackgroundTurnOwner(entry: SessionEntry, previousDestination?: string) {
  const route = entry.$backgroundTurn;
  return Boolean(
    entry.spawnedBy ||
    entry.completionOwnerSessionKey ||
    (route &&
      (route.endedAt === undefined || route.key !== previousDestination) &&
      isSameSessionOccurrence({ sessionId: route.sourceId }, { sessionId: entry.sessionId })),
  );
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
        return link?.sessionKey === sessionKey && link.clientRunId === runId;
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
    ...(executionRunId !== runId ? { executionRunId } : {}),
    sessionKey,
  };
}

export async function bindBackgroundTurn(params: {
  turn: BackgroundTurn;
  cfg: OpenClawConfig;
  copy: CreatedGatewaySession;
  pending: SessionEntry;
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
    if (!live || (live.executionRunId ?? live.runId) !== (turn.executionRunId ?? turn.runId)) {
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
  const input = await readInput(clientRunId)
    .then((found) => (found || clientRunId === executionRunId ? found : readInput(executionRunId)))
    .catch(() => undefined);
  assertLive();
  const message = input && readTranscriptEventMessage(input.event);
  const request =
    message?.role === "user" &&
    (!message.provenance || normalizeInputProvenance(message.provenance)?.kind === "external_user")
      ? deriveTaskSessionTitle(
          projectSessionDisplayMessage(message, { flattenMarkdown: true })?.text ?? "",
        )
      : undefined;
  const previous = copy.previousBackgroundKey;
  return applySessionEntryReplacements({
    agentId: copy.agentId,
    storePath: copy.storePath,
    sessionKeys: [turn.sessionKey, copy.key, ...(previous ? [previous] : [])],
    requireWriteSuccess: true,
    assertCommitAllowed: assertLive,
    update(entries) {
      const source = entries.find((item) => item.sessionKey === turn.sessionKey)?.entry;
      const target = entries.find((item) => item.sessionKey === copy.key)?.entry;
      const destination = previous && entries.find((item) => item.sessionKey === previous)?.entry;
      if (
        !source ||
        !target?.initializationPending ||
        !isDeepStrictEqual(target, params.pending) ||
        !copy.isNew ||
        !isSameSessionOccurrence({ sessionId: source.sessionId }, origin) ||
        (source.lastRunId && matchesPersistedClientRunId(source.lastRunId, turn.runId)) ||
        hasBackgroundTurnOwner(source, previous) ||
        (destination &&
          source.$backgroundTurn &&
          isSameSessionOccurrence(source.$backgroundTurn, destination)) ||
        !isSameSessionOccurrence(copy.entry, target) ||
        target.forkSource?.sessionKey !== turn.sessionKey ||
        !isSameSessionOccurrence(target.forkSource, origin)
      ) {
        throw new Error("The request or copy changed.");
      }
      source.$backgroundTurn = {
        runId: turn.runId,
        sourceId: source.sessionId,
        request,
        afterEntryId: copy.backgroundAfterEntryId,
        executionRunId: turn.executionRunId,
        key: copy.key,
        sessionId: target.sessionId,
        lifecycleRevision: target.lifecycleRevision,
      };
      delete target.initializationPending;
      return {
        result: target,
        replacements: [
          { sessionKey: turn.sessionKey, entry: source },
          { sessionKey: copy.key, entry: target },
        ],
      };
    },
  });
}

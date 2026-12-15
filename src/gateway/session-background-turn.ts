import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { sessionEntryViewPrecondition } from "../config/sessions/session-entry-view.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext, hasLiveAgentRunContext } from "../infra/agent-run-registry.js";
import { readRunWorkflowSkill } from "../skills/runtime/run-usage.js";
import type { CreatedGatewaySession } from "./session-create-service.types.js";
import { resolveSessionStoreKey } from "./session-store-key.js";

export type BackgroundTurn = {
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
): BackgroundTurn | undefined {
  const sessionKey = resolveSessionStoreKey({ cfg, sessionKey: requestedKey });
  const run = getAgentRunContext(runId);
  if (
    run?.sessionKey !== sessionKey ||
    (sessionId &&
      run.sessionId &&
      !isSameSessionOccurrence({ sessionId }, { sessionId: run.sessionId })) ||
    !hasLiveAgentRunContext(runId) ||
    getSubagentRunByRunId(runId)
  ) {
    return undefined;
  }
  const skill = readRunWorkflowSkill(runId);
  return skill ? { runId, skillName: skill.name, sessionKey } : undefined;
}

export async function bindWorkflowResult(params: {
  turn: BackgroundTurn;
  cfg: OpenClawConfig;
  copy: CreatedGatewaySession;
  assertCurrent: () => void;
}) {
  const { turn, cfg, copy, assertCurrent } = params;
  const origin = copy.entry.forkSource;
  if (!origin || origin.sessionKey !== turn.sessionKey || turn.sessionKey === copy.key) {
    throw new Error("The copy belongs to another conversation.");
  }
  const assertLive = () => {
    assertCurrent();
    if (!findBackgroundableTurn(cfg, turn.sessionKey, turn.runId, origin.sessionId)) {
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
        source.sessionId !== origin.sessionId ||
        source.lastRunId === turn.runId ||
        hasBackgroundTurnOwner(source) ||
        !isSameSessionOccurrence(copy.entry, target) ||
        target.forkSource?.sessionId !== source.sessionId ||
        target.forkSource.sessionKey !== turn.sessionKey
      ) {
        throw new Error("The workflow or copy changed.");
      }
      source.$backgroundTurn = {
        runId: turn.runId,
        sourceId: source.sessionId,
        skillName: turn.skillName,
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
  result: string | { interrupted: string },
  assertCurrent?: () => void,
) {
  const { appendAssistantMessageToSessionTranscript } =
    await import("../config/sessions/transcript.runtime.js");
  const target = {
    sessionKey: destination.key,
    agentId,
    storePath,
    ...sessionEntryViewPrecondition(destination),
    idempotencyKey: "workflow-result:" + destination.runId,
    assertCurrent,
  };
  const saved = await appendAssistantMessageToSessionTranscript({
    ...target,
    ...(typeof result === "string"
      ? { text: result }
      : { text: result.interrupted, stopReason: "aborted" as const }),
  }).catch(() => undefined);
  if (saved?.ok || saved?.code) {
    return saved;
  }
  return appendAssistantMessageToSessionTranscript({
    ...target,
    text: "The workflow finished. Check the original chat for its outcome.",
  });
}

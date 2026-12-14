import { SubagentRegistryWriteError } from "../agents/subagents/registry/subagent-registry-persistence.js";
import {
  getSubagentRunByRunId,
  registerSubagentRun,
} from "../agents/subagents/registry/subagent-registry.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext, hasLiveAgentRunContext } from "../infra/agent-run-registry.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { readRunWorkflowSkill } from "../skills/runtime/run-usage.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import type { CreatedGatewaySession } from "./session-create-service.types.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

export type BackgroundTurn = {
  runId: string;
  skillName: string;
  sessionKey: string;
};

export function hasBackgroundTurnOwner(entry: SessionEntry) {
  return Boolean(entry.spawnedBy || entry.$backgroundTurn || entry.completionOwnerSessionKey);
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

function reportsToCopy(turn: BackgroundTurn, key: string) {
  const owner = getSubagentRunByRunId(turn.runId);
  return owner?.childSessionKey === turn.sessionKey && owner.requesterSessionKey === key;
}

function registrationMayHaveCommitted(error: unknown) {
  return (
    hasSqliteWorkerOutcomeUnknown(error) ||
    (error instanceof SubagentRegistryWriteError && error.outcome === "committed")
  );
}

export function backgroundTurnFailureMessage(turn: BackgroundTurn, key: string, error: unknown) {
  if (reportsToCopy(turn, key)) {
    return "The workflow will send its result to the copy, but setup was interrupted. Open the copy to check it.";
  }
  if (registrationMayHaveCommitted(error)) {
    return "A copy was created. Check both chats to see where the workflow finished.";
  }
  return "A separate copy was created. The workflow stayed in the original chat.";
}

export async function registerBackgroundTurn(params: {
  turn: BackgroundTurn;
  cfg: OpenClawConfig;
  copy: CreatedGatewaySession;
  assertCurrent: () => void;
  resolveGatewayContext?: GatewayContextResolver;
}): Promise<string> {
  const { turn, copy, assertCurrent, cfg } = params;
  const source = copy.entry.forkSource;
  const child = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg,
    key: turn.sessionKey,
    agentId: copy.agentId,
    assertActive: assertCurrent,
  });
  const original = child.entry;
  if (
    !source ||
    !original ||
    child.agentId !== copy.agentId ||
    child.storePath !== copy.storePath ||
    turn.sessionKey === copy.key ||
    source.sessionKey !== turn.sessionKey ||
    !isSameSessionOccurrence(source, { sessionId: original.sessionId })
  ) {
    throw new Error("Refresh your chats to find the original conversation.");
  }
  const assertRun = () => {
    assertCurrent();
    if (
      !reportsToCopy(turn, copy.key) &&
      !findBackgroundableTurn(cfg, turn.sessionKey, turn.runId, source.sessionId)
    ) {
      throw new Error("This workflow is no longer available to move.");
    }
  };
  assertRun();
  const matchesRun = (stored?: string) =>
    stored !== undefined && matchesPersistedClientRunId(stored, turn.runId);
  const pair = {
    agentId: child.agentId,
    storePath: child.storePath,
    sessionKeys: [turn.sessionKey, copy.key],
    requireWriteSuccess: true,
  };
  const linked = await applySessionEntryReplacements<boolean>({
    ...pair,
    assertCommitAllowed: assertRun,
    update(entries) {
      const from = entries.find((row) => row.sessionKey === turn.sessionKey)?.entry;
      const to = entries.find((row) => row.sessionKey === copy.key)?.entry;
      if (
        !from ||
        !isSameSessionOccurrence(original, from) ||
        !to ||
        !isSameSessionOccurrence(copy.entry, to) ||
        to.forkSource?.sessionKey !== turn.sessionKey ||
        !isSameSessionOccurrence(source, to.forkSource)
      ) {
        throw new Error("Refresh your chats to find the original conversation.");
      }
      if (
        from.spawnedBy === copy.key &&
        matchesRun(from.$backgroundTurn?.runId) &&
        matchesRun(to.$movedRunId) &&
        reportsToCopy(turn, copy.key)
      ) {
        return { result: false };
      }
      if (hasBackgroundTurnOwner(from) || to.$movedRunId) {
        throw new Error("This workflow is no longer available to move.");
      }
      const backgroundTurn = {
        runId: turn.runId,
        ...(matchesRun(from.lastRunId) ? { endedAt: from.endedAt } : {}),
      };
      return {
        result: true,
        replacements: [
          {
            sessionKey: turn.sessionKey,
            entry: { ...from, spawnedBy: copy.key, $backgroundTurn: backgroundTurn },
          },
          { sessionKey: copy.key, entry: { ...to, $movedRunId: turn.runId } },
        ],
      };
    },
  });
  if (!linked) {
    return turn.runId;
  }
  try {
    await registerSubagentRun(
      {
        runId: turn.runId,
        childSessionKey: turn.sessionKey,
        childAgentId: child.agentId,
        sessionEntry: original,
        requesterSessionKey: copy.key,
        requesterDisplayKey: copy.key,
        requesterAgentId: copy.agentId,
        task: turn.skillName,
        label: turn.skillName,
        cleanup: "keep",
        spawnMode: "session",
        expectsCompletionMessage: true,
        gatewayContextResolver: params.resolveGatewayContext,
      },
      {
        assertCurrent: assertRun,
        assertPublicationCurrent: assertCurrent,
        acceptedRunReplay: true,
      },
    );
    if (!reportsToCopy(turn, copy.key)) {
      throw new Error("Unable to confirm the workflow in the copy. Refresh your chats.");
    }
    return turn.runId;
  } catch (error) {
    if (reportsToCopy(turn, copy.key) || registrationMayHaveCommitted(error)) {
      throw error;
    }
    await applySessionEntryReplacements({
      ...pair,
      assertCommitAllowed() {
        if (reportsToCopy(turn, copy.key)) {
          throw error;
        }
      },
      update(entries) {
        const replacements = [];
        for (const row of entries) {
          const { sessionKey, entry } = row;
          if (
            sessionKey === turn.sessionKey &&
            isSameSessionOccurrence(original, entry) &&
            entry.spawnedBy === copy.key &&
            matchesRun(entry.$backgroundTurn?.runId)
          ) {
            delete entry.spawnedBy;
            delete entry.$backgroundTurn;
            replacements.push(row);
          } else if (
            sessionKey === copy.key &&
            isSameSessionOccurrence(copy.entry, entry) &&
            matchesRun(entry.$movedRunId)
          ) {
            delete entry.$movedRunId;
            replacements.push(row);
          }
        }
        return { result: undefined, replacements };
      },
    });
    throw error;
  }
}

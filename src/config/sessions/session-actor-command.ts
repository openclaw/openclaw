import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import type {
  SessionActorAuthorityFacts,
  SessionActorOperations,
  SessionActorPhaseInputs,
} from "./session-actor-contract.js";
import type { SessionTurnPlan } from "./session-turn.types.js";

export const transcriptOrderKey = (sessionId: string) => `turn-id:${sessionId}`;

export function toolUsageOrderKeys(runId?: string, rows: readonly { toolId: string }[] = []) {
  const keys = rows.map(({ toolId }) => `resource:tool-score:${toolId}`);
  if (runId) {
    keys.push(`resource:tool-run:${runId}`);
  }
  return keys;
}

export function transcriptWriteKeys(sessionKey: string, sessionId: string) {
  return [sessionKey, transcriptOrderKey(sessionId)];
}

export function sessionActorCommandKeys(
  sessionKey: string,
  input: SessionActorPhaseInputs[keyof SessionActorPhaseInputs],
) {
  if ("turn" in input && input.turn) {
    return sessionActorWriteKeys(sessionKey, input.turn);
  }
  if ("append" in input && input.append?.initialization) {
    return [];
  }
  const sessionId =
    "append" in input && input.append
      ? input.append.input.scope.sessionId
      : "eventJson" in input && "sessionId" in input
        ? input.sessionId
        : undefined;
  const keys = sessionId ? transcriptWriteKeys(sessionKey, sessionId) : [sessionKey];
  const usage = "append" in input ? input.append?.toolUsage : undefined;
  return usage
    ? [...keys, ...toolUsageOrderKeys(usage.runId, usage.kind === "flush" ? usage.rows : undefined)]
    : keys;
}

export function sessionActorWriteKeys(sessionKey: string, turn?: SessionTurnPlan) {
  if (!turn) {
    return [sessionKey];
  }
  if (turn.custody || turn.options.initialSessionEntry || turn.options.resolveRuntimeTarget) {
    return [];
  }
  const keys = new Set([
    sessionKey,
    turn.sessionKey,
    transcriptOrderKey(turn.options.expectedSessionId),
  ]);
  for (const predicate of turn.ownerSources ?? []) {
    keys.add(predicate.sessionKey);
  }
  for (const append of turn.options.messages) {
    for (const predicate of append.sources ?? []) {
      keys.add(predicate.sessionKey);
    }
  }
  return [...keys];
}

export function projectSessionActorAuthority(
  state: SessionActorAuthorityFacts,
  reference: SessionActorAuthorityFacts,
): SessionActorAuthorityFacts | true {
  const { target, entry } = state;
  return target === reference.target && entry === reference.entry ? true : { target, entry };
}

export function isSessionActorCommand(command: {
  type: string;
}): command is SqliteWorkerCommand<SessionActorOperations> {
  return command.type.startsWith("session.actor.");
}

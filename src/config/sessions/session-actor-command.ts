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

export function transcriptWriteKeys(sessionKey: string, sessionId: string, label?: string) {
  const keys = [sessionKey, transcriptOrderKey(sessionId)];
  if (label) {
    keys.push("label:" + label);
  }
  return keys;
}

export function sessionActorCommandKeys(
  sessionKey: string,
  input: SessionActorPhaseInputs[keyof SessionActorPhaseInputs],
) {
  if ("turn" in input && input.turn) {
    return sessionActorWriteKeys(sessionKey, input.turn);
  }
  const append = "append" in input ? input.append : undefined;
  if (
    append?.initialization &&
    (append.kind === "message" ? append.input.pendingInput : append.input.message?.pendingInput)
  ) {
    return [];
  }
  const sessionId =
    append?.input.scope.sessionId ??
    ("eventJson" in input && "sessionId" in input ? input.sessionId : undefined);
  const keys = sessionId
    ? transcriptWriteKeys(sessionKey, sessionId, append?.initialization?.entry.label)
    : [sessionKey];
  const usage = append?.toolUsage;
  return usage
    ? [...keys, ...toolUsageOrderKeys(usage.runId, usage.kind === "flush" ? usage.rows : undefined)]
    : keys;
}

export function sessionActorWriteKeys(sessionKey: string, turn?: SessionTurnPlan) {
  if (!turn) {
    return [sessionKey];
  }
  if (turn.custody || turn.options.resolveRuntimeTarget) {
    return [];
  }
  const keys = new Set([
    sessionKey,
    ...transcriptWriteKeys(
      turn.sessionKey,
      turn.options.expectedSessionId,
      turn.options.initialSessionEntry?.label,
    ),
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

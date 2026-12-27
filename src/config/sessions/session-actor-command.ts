import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import type {
  SessionActorAuthorityFacts,
  SessionActorOperations,
  SessionActorPhaseInputs,
} from "./session-actor-contract.js";
import type { SessionTurnPlan } from "./session-turn.types.js";

export const transcriptOrderKey = (sessionId: string) => `turn-id:${sessionId}`;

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
  const sessionId =
    "append" in input && input.append
      ? input.append.input.scope.sessionId
      : "eventJson" in input && "sessionId" in input
        ? input.sessionId
        : undefined;
  return sessionId ? transcriptWriteKeys(sessionKey, sessionId) : [sessionKey];
}

export function sessionActorWriteKeys(sessionKey: string, turn?: SessionTurnPlan) {
  if (!turn) {
    return [sessionKey];
  }
  // Deferred and directly addressed appends share this key even across a move.
  const keys = new Set([
    sessionKey,
    turn.sessionKey,
    transcriptOrderKey(turn.options.expectedSessionId),
  ]);
  if (turn.custody) {
    keys.add(turn.custody.sessionKey);
    for (const source of turn.custody.sources ?? []) {
      keys.add(source.sessionKey);
    }
  }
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

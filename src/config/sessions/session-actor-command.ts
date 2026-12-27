import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import type {
  SessionActorAuthorityFacts,
  SessionActorOperations,
} from "./session-actor-contract.js";
import type { SessionTurnPlan } from "./session-turn.types.js";

export function sessionActorWriteKeys(sessionKey: string, turn?: SessionTurnPlan) {
  if (!turn) {
    return [sessionKey];
  }
  // Deferred and directly addressed appends share this key even across a move.
  const keys = new Set([sessionKey, turn.sessionKey, `turn-id:${turn.options.expectedSessionId}`]);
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

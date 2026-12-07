import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import type {
  SessionActorAuthorityFacts,
  SessionActorOperations,
} from "./session-actor-contract.js";

/** True refers to this command's exact first admission preimage. */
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

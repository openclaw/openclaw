import {
  isHostGeneratedInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";

/**
 * A turn in a helper an agent spawned that an agent or the Gateway started rather than a person,
 * such as the parent continuing it with sessions_send or the helper waking when its own helpers
 * settle. Its answer goes back to the agent, so it is no person's reply. The session's spawn
 * lineage says it is a helper, and the turn's input provenance says nobody typed it. A wake that
 * carries an answer a person is still owed, such as a background command a person asked for, is
 * that person's reply instead.
 */
export function isAgentDrivenHelperTurn(params: {
  sessionKey: string | undefined;
  entry: { spawnedBy?: string } | undefined;
  inputProvenance: InputProvenance | undefined;
  personAwaitsReply?: boolean;
}): boolean {
  return (
    !params.personAwaitsReply &&
    Boolean(params.entry?.spawnedBy) &&
    isSubagentSessionKey(params.sessionKey) &&
    isHostGeneratedInputProvenance(params.inputProvenance)
  );
}

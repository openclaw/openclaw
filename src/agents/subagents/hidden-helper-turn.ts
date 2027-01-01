import { captureNotificationRunFacts } from "../../gateway/notification-run-facts.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";

const PRIVATE_HELPER_COORDINATION_SOURCES: Readonly<
  Partial<Record<InputProvenance["kind"], ReadonlySet<string>>>
> = {
  inter_session: new Set(["sessions_send", "subagent_announce", "subagent_settle"]),
  internal_system: new Set(["exec"]),
};

/**
 * A turn in a helper an agent spawned that only coordinates with other agents, such as the parent
 * continuing it with sessions_send or the helper waking when its own helpers settle. Its answer
 * goes back to the agent, so it is no person's reply. The session's spawn lineage says it is a
 * helper, and the turn's input provenance names a coordination source. A wake that carries an
 * answer a person is still owed, such as a background command a person asked for or the settle
 * wake that resumes a person's request the helper yielded on, is that person's reply instead.
 */
export function isAgentDrivenHelperTurn(params: {
  sessionKey: string | undefined;
  entry: { spawnedBy?: string } | undefined;
  inputProvenance: InputProvenance | undefined;
  personAwaitsReply?: boolean;
}): boolean {
  const provenance = params.inputProvenance;
  const sourceTool = provenance?.sourceTool;
  return (
    !params.personAwaitsReply &&
    Boolean(params.entry?.spawnedBy) &&
    isSubagentSessionKey(params.sessionKey) &&
    provenance !== undefined &&
    sourceTool !== undefined &&
    PRIVATE_HELPER_COORDINATION_SOURCES[provenance.kind]?.has(sourceTool) === true
  );
}

/**
 * Whether a person is owed the reply of the turn a run carries, read when that turn yields so
 * the settle wake that resumes it keeps the person's alert. Every run not marked as a hidden
 * helper turn is owed to a person, so a run with no recorded context keeps its alert too.
 */
export function personAwaitsRunReply(runId: string): boolean {
  return captureNotificationRunFacts(runId)?.hiddenHelper !== true;
}

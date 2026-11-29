import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { isSessionRunStateActive } from "../shared/session-run-state.js";
import type { TuiBackend } from "./tui-backend.js";

/**
 * After Esc stops a turn (and that turn's subagents), say how many subagents from earlier
 * turns are still working. A child paused on its own subagents counts while they run.
 */
export async function describeBackgroundSubagents(
  client: Pick<TuiBackend, "listSessions">,
  target: { sessionKey: string; agentId?: string },
): Promise<string | undefined> {
  // Best-effort: the Stop already succeeded, so a failed read only skips the notice.
  const children = await client
    .listSessions({
      spawnedBy: target.sessionKey,
      ...(target.agentId ? { agentId: target.agentId } : {}),
    })
    .catch(() => undefined);
  const running =
    children?.sessions.filter(
      (row) =>
        isSubagentSessionKey(row.key) &&
        (row.hasActiveSubagentRun === true || isSessionRunStateActive(row)),
    ).length ?? 0;
  return running > 0
    ? `Stopped turn (${running} background subagent${running === 1 ? "" : "s"} still running)`
    : undefined;
}

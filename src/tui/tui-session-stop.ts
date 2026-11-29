import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { isSessionRunStateActive } from "../shared/session-run-state.js";
import type { TuiBackend } from "./tui-backend.js";

type StopTarget = { sessionKey: string; agentId?: string };
type StopResult = Awaited<ReturnType<NonNullable<TuiBackend["abortSession"]>>>;

/** `/stop` fell back to the turn Stop: this caller may not stop the whole session. */
export const TUI_TURN_ONLY_STOP =
  "/stop can stop only your own turn in this session; it could not stop the rest of its work.";

/**
 * `/stop` is the whole-session Stop where the backend has one; Esc and `/abort` (and the
 * embedded `--local` backend) stop only the current turn.
 */
export async function sendTuiStop(
  client: Pick<TuiBackend, "abortChat" | "abortSession">,
  target: StopTarget,
  wholeSession?: boolean,
  pendingRunId?: string | null,
): Promise<StopResult> {
  if (!wholeSession || !client.abortSession) {
    return await client.abortChat(target);
  }
  const result = await client.abortSession(target);
  // sessions.abort reports one run id, but it also stopped the queued submit's run.
  return !result.aborted || result.turnOnly || !pendingRunId
    ? result
    : { ...result, runIds: [...(result.runIds ?? []), pendingRunId] };
}

/** The chat-log line after a Stop, if the user should know about work it left running. */
export async function describeTuiStop(
  client: Pick<TuiBackend, "listSessions">,
  target: StopTarget,
  result: StopResult,
  scope: { wholeSession?: boolean; local?: boolean },
): Promise<string | undefined> {
  if (result.turnOnly) {
    return TUI_TURN_ONLY_STOP;
  }
  // A whole-session Stop leaves nothing to report; local mode has no turn-scoped cascade.
  if (!result.aborted || scope.wholeSession || scope.local) {
    return undefined;
  }
  return await describeBackgroundSubagents(client, target);
}

/**
 * After Esc stops a turn (and that turn's subagents), say how many subagents from earlier
 * turns are still working. A child paused on its own subagents counts while they run.
 */
async function describeBackgroundSubagents(
  client: Pick<TuiBackend, "listSessions">,
  target: StopTarget,
): Promise<string | undefined> {
  let running = 0;
  try {
    // Finished children share the list, so read every page before counting.
    for (let offset = 0; ;) {
      const page = await client.listSessions({
        spawnedBy: target.sessionKey,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        ...(offset > 0 ? { offset } : {}),
      });
      running += page.sessions.filter(
        (row) =>
          isSubagentSessionKey(row.key) &&
          (row.hasActiveSubagentRun === true || isSessionRunStateActive(row)),
      ).length;
      if (!page.hasMore || page.sessions.length === 0) {
        break;
      }
      offset += page.sessions.length;
    }
  } catch {
    // Best-effort: the Stop already succeeded, so a failed read only skips the notice.
    return undefined;
  }
  return running > 0
    ? `Stopped turn (${running} background subagent${running === 1 ? "" : "s"} still running; /stop stops all)`
    : undefined;
}

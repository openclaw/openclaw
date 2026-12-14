import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { isSessionRunStateActive } from "../shared/session-run-state.js";
import type { TuiBackend } from "./tui-backend.js";

type StopTarget = { sessionKey: string; agentId?: string };
type StopResult = Awaited<ReturnType<NonNullable<TuiBackend["abortSession"]>>>;

export const TUI_TURN_ONLY_STOP =
  "/stop can stop only your own turn in this session; it could not stop the rest of its work.";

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
  return !result.aborted || result.turnOnly || !pendingRunId
    ? result
    : { ...result, runIds: [...(result.runIds ?? []), pendingRunId] };
}

export async function describeTuiStop(
  client: Pick<TuiBackend, "listSessions">,
  target: StopTarget,
  result: StopResult,
  scope: { wholeSession?: boolean; local?: boolean },
): Promise<string | undefined> {
  if (result.turnOnly) {
    return TUI_TURN_ONLY_STOP;
  }
  if (!result.aborted || scope.wholeSession || scope.local) {
    return undefined;
  }
  return await describeBackgroundSubagents(client, target);
}

async function describeBackgroundSubagents(
  client: Pick<TuiBackend, "listSessions">,
  target: StopTarget,
): Promise<string | undefined> {
  let running = 0;
  try {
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
    return undefined;
  }
  return running > 0
    ? `Stopped turn (${running} background subagent${running === 1 ? "" : "s"} still running; /stop stops all)`
    : undefined;
}

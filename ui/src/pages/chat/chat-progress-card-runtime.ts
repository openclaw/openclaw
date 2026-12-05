import type { GatewaySessionRow } from "../../api/types.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import type { SessionProgressCardRuntime } from "../../lib/session-progress-runtime.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { endedWithoutFinishing, type SubagentRoster } from "./chat-spawned-subagent.ts";
import { directChildren } from "./chat-subagent-wait.ts";

/** Project the existing child query without another status owner or history read. */
export function projectProgressCardRuntime(
  session: GatewaySessionRow | undefined,
  roster: SubagentRoster,
  updatedAt: number,
  connected?: boolean,
): SessionProgressCardRuntime {
  let childError: string | undefined;
  const waitingNames: string[] = [];
  const children =
    session && roster.subagentSessionsHydrated && !roster.subagentSessionsPending
      ? { running: 0, queued: 0, waiting: 0, failed: 0, stopped: 0 }
      : undefined;
  if (session && children) {
    const outcomeStart = Math.max(updatedAt, session.startedAt ?? 0);
    const dayAgo = Date.now() - 24 * 60 * 60_000;
    for (const row of directChildren(session, roster)) {
      if (row.status === "queued") {
        children.queued++;
      } else if (isSessionRunStateActive(row)) {
        children.running++;
      } else if (row.hasActiveSubagentRun) {
        children.waiting++;
        waitingNames.push(resolveSessionDisplayName(row.key, row));
      } else if (row.endedAt !== undefined && row.endedAt >= outcomeStart && row.endedAt > dayAgo) {
        const outcome = endedWithoutFinishing(row);
        if (outcome === "failed") {
          children.failed++;
          childError ??= row.lastRunError
            ? `${resolveSessionDisplayName(row.key, row)}: ${row.lastRunError}`
            : resolveSessionDisplayName(row.key, row);
        } else if (outcome === "stopped") {
          children.stopped++;
        }
      }
    }
    // Stop observing the clock once the last visible outcome ages out.
    if (children.failed || children.stopped) {
      readVisibleTime(60_000);
    }
  }
  return {
    known: Boolean(session),
    connected,
    hasActiveSubagentRun:
      session?.hasActiveSubagentRun === true ||
      Boolean(children && children.running + children.queued + children.waiting > 0),
    lastRunError: session?.lastRunError,
    childError,
    waitingOn: waitingNames.join(", ") || undefined,
    children,
  };
}

import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ProgressContinuationDraft } from "../channels/progress-continuation.js";
import {
  listOwnedYieldWaits,
  onYieldWaitReleased,
  type ProcessSession,
} from "./bash-process-registry.js";
import { followRunToolActivity } from "./run-tool-activity.js";

type LiveDraft = {
  draft: ProgressContinuationDraft;
  members: Set<ProcessSession>;
  wakes: number;
  unanswered: boolean;
};

export type ExecWakeProgress = {
  carry: () => boolean;
  leave: (outcome?: "failed") => void;
};

const liveDrafts = new Set<LiveDraft>();

function projectCommand(session: ProcessSession): Parameters<ProgressContinuationDraft["push"]>[0] {
  return {
    itemId: `exec-wait:${session.id}`,
    kind: "subagent",
    title: truncateUtf16Safe(session.title?.trim() || "Background command", 120),
    phase: session.exited ? "end" : "update",
    status: !session.exited
      ? "running"
      : session.terminalStatus === "completed"
        ? "completed"
        : "failed",
  };
}

function endedQuietly(session: ProcessSession): boolean {
  return (
    session.resumesYieldedRun === false ||
    session.requestCancelled === true ||
    session.cancellationRequested === true ||
    session.terminalPollObserved === true ||
    session.exitReason === "manual-cancel"
  );
}

function settle(live: LiveDraft): void {
  if (live.members.size > 0 || live.wakes > 0 || !liveDrafts.delete(live)) {
    return;
  }
  if (live.unanswered) {
    live.draft.push({
      itemId: "exec-wait:result",
      kind: "subagent",
      title: "The result could not be delivered",
      phase: "end",
      status: "failed",
    });
  }
  live.draft.retire(live.unanswered ? "failed" : undefined);
}

function track(live: LiveDraft, runId: string): boolean {
  const waits = listOwnedYieldWaits(runId);
  for (const session of waits) {
    if (live.members.has(session)) {
      continue;
    }
    live.members.add(session);
    live.draft.push(projectCommand(session));
    onYieldWaitReleased(session, (adopted) => {
      live.members.delete(session);
      live.unanswered ||= !adopted && !endedQuietly(session);
      settle(live);
    });
  }
  return waits.length > 0;
}

export function adoptExecProgressDraft(runId: string, draft: ProgressContinuationDraft): boolean {
  const waits = listOwnedYieldWaits(runId);
  if (
    waits.length === 0 ||
    [...liveDrafts].some((live) => waits.some((session) => live.members.has(session)))
  ) {
    return false;
  }
  const live: LiveDraft = { draft, members: new Set(), wakes: 0, unanswered: false };
  liveDrafts.add(live);
  track(live, runId);
  return true;
}

export function joinExecWakeProgress(
  resumesRunId: string,
  runId: string,
): ExecWakeProgress | undefined {
  const live = [...liveDrafts].find((candidate) =>
    [...candidate.members].some((session) => session.resumeOwnerRunId === resumesRunId),
  );
  if (!live) {
    return undefined;
  }
  live.wakes++;
  for (const session of live.members) {
    if (session.exited) {
      live.draft.push(projectCommand(session));
    }
  }
  const stopActivity = followRunToolActivity(live.draft, runId, "requester:tool");
  let joined = true;
  return {
    carry: () => joined && track(live, runId),
    leave: (outcome) => {
      if (!joined) {
        return;
      }
      track(live, runId);
      joined = false;
      stopActivity();
      live.wakes--;
      live.unanswered = outcome === "failed";
      settle(live);
    },
  };
}

import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  endProgressDraft,
  type ProgressContinuationDraft,
} from "../channels/progress-continuation.js";
import {
  listOwnedYieldWaits,
  onYieldWaitReleased,
  type ProcessSession,
} from "./bash-process-registry.js";
import { followRunToolActivity } from "./run-tool-activity.js";

type LiveDraft = {
  draft: ProgressContinuationDraft;
  members: Set<ProcessSession>;
  runs: Set<string>;
  wakes: number;
  ending?: keyof typeof ENDING_TEXT;
};

export type ExecWakeProgress = {
  carry: () => boolean;
  leave: (outcome?: "answered" | keyof typeof ENDING_TEXT) => void;
};

const ENDING_TEXT = {
  failed: "Couldn’t answer with this result. Send a message to try again.",
  blocked: "Couldn’t answer with this result.",
  unclear: "The result may not have reached you. Send a message to ask for it again.",
};

const liveDrafts = new Set<LiveDraft>();

function projectCommand(
  session: ProcessSession,
  openStatus: "running" | "wait ended" = "running",
): Parameters<ProgressContinuationDraft["push"]>[0] {
  const title = truncateUtf16Safe(session.title?.trim() || "Background command", 120);
  const status = !session.exited
    ? openStatus
    : session.terminalStatus === "completed"
      ? "completed"
      : "failed";
  return {
    itemId: `exec-wait:${session.id}`,
    kind: "subagent",
    title,
    summary: `${title}: ${status}`,
    phase: status === "running" ? "update" : "end",
    status,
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
  endProgressDraft(live.draft, live.ending && ENDING_TEXT[live.ending]);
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
      const quiet = endedQuietly(session);
      if (quiet || !adopted) {
        live.draft.push(projectCommand(session, "wait ended"));
      }
      if (!quiet && !adopted) {
        live.ending ??= "blocked";
      }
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
  const live: LiveDraft = {
    draft,
    members: new Set(),
    runs: new Set([runId]),
    wakes: 0,
  };
  liveDrafts.add(live);
  track(live, runId);
  return true;
}

export function joinExecWakeProgress(
  resumesRunId: string,
  runId: string,
): ExecWakeProgress | undefined {
  const live = [...liveDrafts].find((candidate) => candidate.runs.has(resumesRunId));
  if (!live) {
    return undefined;
  }
  live.runs.add(runId);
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
      if (outcome) {
        live.ending = outcome === "answered" ? undefined : outcome;
      }
      settle(live);
    },
  };
}

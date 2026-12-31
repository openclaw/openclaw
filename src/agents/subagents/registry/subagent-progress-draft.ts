import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ProgressContinuationDraft } from "../../../channels/progress-continuation.js";
import type { AcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import { formatSubagentProgressReference } from "../../agent-activity-presentation.js";
import { followRunToolActivity } from "../../run-tool-activity.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { isSubagentDeliveryClosed, resultsBeingRead } from "./subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_KILLED,
  subagentWorkerOutcomeStatus,
} from "./subagent-lifecycle-events.js";
import { type LiveDraft, liveByTask, liveByWake } from "./subagent-live-progress.js";
import { getSubagentRunsForChildSession } from "./subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { latestSubagentRun } from "./subagent-run-generation.js";

type ProgressItem = Parameters<ProgressContinuationDraft["push"]>[0];

const taskId = (entry: SubagentRunRecord) => entry.taskRunId ?? entry.runId;

function owesCompletion(entry: SubagentRunRecord | undefined): entry is SubagentRunRecord {
  return (
    entry !== undefined &&
    entry.expectsCompletionMessage === true &&
    entry.endedReason !== SUBAGENT_ENDED_REASON_KILLED &&
    !isSubagentDeliveryClosed(entry) &&
    (entry.delivery?.status ?? "pending") === "pending"
  );
}

function currentRow(
  id: string,
  childSessionKey: string,
  childAgentId?: string,
): SubagentRunRecord | undefined {
  return latestSubagentRun(
    getSubagentRunsForChildSession(childSessionKey, childAgentId),
    (entry) => taskId(entry) === id,
  );
}

function projectChild(entry: SubagentRunRecord): ProgressItem {
  const paused = isSubagentPausedByYield(entry);
  const ended = entry.execution.status === "terminal" && !paused;
  const outcome = ended
    ? subagentWorkerOutcomeStatus(entry.endedReason, entry.execution.outcome)
    : undefined;
  return {
    itemId: taskId(entry),
    kind: "subagent",
    title: [
      truncateUtf16Safe(entry.label ?? entry.taskName ?? "Subagent", 120),
      formatSubagentProgressReference(entry.childSessionKey),
    ]
      .filter(Boolean)
      .join(" "),
    phase: ended ? "end" : "update",
    status:
      outcome === "ok"
        ? "completed"
        : outcome === "error" || outcome === "timeout"
          ? "failed"
          : outcome === "killed"
            ? "stopped"
            : outcome === "interrupted"
              ? "interrupted"
              : ended || paused
                ? undefined
                : "running",
    summary: paused ? "waiting" : outcome === "unknown" ? "outcome unknown" : undefined,
  };
}

function track(live: LiveDraft, entries: readonly SubagentRunRecord[]): void {
  for (const entry of entries) {
    const id = taskId(entry);
    if (live.members.has(id) || !owesCompletion(entry)) {
      continue;
    }
    live.members.set(id, {
      childSessionKey: entry.childSessionKey,
      childAgentId: entry.childAgentId,
      row: entry,
      stopEvents: followRunToolActivity(live.draft, entry.runId, `${id}:tool`),
    });
    liveByTask.set(id, live);
    live.draft.push(projectChild(entry));
  }
}

function drop(live: LiveDraft, id: string): void {
  live.members.get(id)?.stopEvents();
  live.members.delete(id);
  liveByTask.delete(id);
}

function retire(live: LiveDraft): void {
  live.stopChanges();
  for (const id of live.members.keys()) {
    drop(live, id);
  }
  live.draft.retire();
}

function reconcile(live: LiveDraft): void {
  for (const [id, member] of live.members) {
    const row = currentRow(id, member.childSessionKey, member.childAgentId);
    if (row === member.row) {
      continue;
    }
    if (row) {
      live.draft.push(projectChild(row));
    }
    if (!owesCompletion(row)) {
      drop(live, id);
      continue;
    }
    if (row.runId !== member.row.runId) {
      member.stopEvents();
      member.stopEvents = followRunToolActivity(live.draft, row.runId, `${id}:tool`);
    }
    member.row = row;
  }
  if (live.members.size === 0) {
    retire(live);
  }
}

export function adoptSubagentProgressDraft(
  spawns: readonly AcceptedSessionSpawn[],
  draft: ProgressContinuationDraft,
): boolean {
  const entries = spawns
    .filter((spawn) => spawn.expectsCompletionMessage === true)
    .map((spawn) => currentRow(spawn.runId, spawn.childSessionKey));
  if (
    entries.length === 0 ||
    !entries.every(owesCompletion) ||
    entries.some(
      (entry) =>
        liveByTask.has(taskId(entry)) ||
        hasSubagentKill(entry) ||
        resultsBeingRead.has(entry.runId),
    )
  ) {
    return false;
  }
  const live: LiveDraft = { draft, members: new Map(), stopChanges: () => undefined };
  live.stopChanges = subscribeSubagentRunChanges("projection", () => reconcile(live));
  track(live, entries);
  return true;
}

export function trackSubagentProgressYield(
  requesterTurnRunId: string,
  entries: readonly SubagentRunRecord[],
): void {
  const live = liveByWake.get(requesterTurnRunId);
  if (live && live.members.size > 0) {
    track(live, entries);
  }
}

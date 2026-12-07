import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { isAcceptedSpawnCustodyRow } from "./subagent-registry-spawn-acceptance.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { hasPendingRequesterTurnResult } from "./subagent-requester-turn-custody.js";

export const SUBAGENT_SESSION_RUN_TTL_MS = 5 * 60_000;

export function needsSubagentActivation(entry: SubagentRunRecord): boolean {
  return (
    entry.execution.status !== "terminal" ||
    entry.cleanupCompletedAt === undefined ||
    Boolean(
      // Collectors retain their spawning turn for cancellation, without owing a requester wake.
      hasPendingRequesterTurnResult(entry) ||
      entry.requesterSettleWake ||
      entry.pauseReason ||
      hasSubagentKill(entry) ||
      entry.collectorLaunchCleanupPending,
    )
  );
}

export function subagentSweepAt(entry: SubagentRunRecord): number {
  if (
    needsSubagentActivation(entry) ||
    entry.delivery?.status === "pending" ||
    entry.delivery?.status === "in_progress" ||
    entry.delivery?.status === "suspended" ||
    // Continuation (karmaterminal, H1 v4): settled rows can still hold an arm or rollback
    // custody, and only the sweeper decides those.
    isAcceptedSpawnCustodyRow(entry)
  ) {
    // Unfinished rows may still own live completion or resource cleanup.
    return 0;
  }
  if (entry.archiveAtMs) {
    return entry.archiveAtMs;
  }
  return entry.cleanup === "keep" && entry.spawnMode !== "session"
    ? Infinity
    : (entry.cleanupCompletedAt ?? Infinity) + SUBAGENT_SESSION_RUN_TTL_MS + 1;
}

/** Only registry publication changes membership; time promotes retained cleanup candidates. */
export class SubagentRunWorkIndex {
  readonly activationRuns = new Map<string, SubagentRunRecord>();
  private readonly sweepRuns = new Map<string, SubagentRunRecord>();
  private readonly deadlines = new Map<string, { at: number; entry: SubagentRunRecord }>();
  private nextSweepAt = Infinity;

  set(runId: string, entry: SubagentRunRecord): void {
    if (needsSubagentActivation(entry)) {
      this.activationRuns.set(runId, entry);
    } else {
      this.activationRuns.delete(runId);
    }
    this.deadlines.delete(runId);
    const at = subagentSweepAt(entry);
    if (at === 0) {
      this.sweepRuns.set(runId, entry);
    } else {
      this.sweepRuns.delete(runId);
      if (at < Infinity) {
        this.deadlines.set(runId, { at, entry });
        this.nextSweepAt = Math.min(this.nextSweepAt, at);
      }
    }
  }

  delete(runId: string): void {
    this.activationRuns.delete(runId);
    this.sweepRuns.delete(runId);
    this.deadlines.delete(runId);
  }

  clear(): void {
    this.activationRuns.clear();
    this.sweepRuns.clear();
    this.deadlines.clear();
    this.nextSweepAt = Infinity;
  }

  sweepCandidates(now: number): Iterable<SubagentRunRecord> {
    if (this.nextSweepAt <= now) {
      this.nextSweepAt = Infinity;
      for (const [runId, { at, entry }] of this.deadlines) {
        if (at <= now) {
          this.deadlines.delete(runId);
          this.sweepRuns.set(runId, entry);
        } else {
          this.nextSweepAt = Math.min(this.nextSweepAt, at);
        }
      }
    }
    return this.sweepRuns.values();
  }
}

import type { ManagedWorktreeGcReceipt, ManagedWorktreeGcResult } from "./types.js";

export function formatWorktreeGcResult(
  result: ManagedWorktreeGcResult | ManagedWorktreeGcReceipt,
  target: "cli" | "health" = "cli",
): string {
  const outcome = "state" in result && result.state !== "completed" ? result.state : result.outcome;
  const limits =
    result.limitsSatisfied === null ? "unknown" : result.limitsSatisfied ? "satisfied" : "exceeded";
  const interrupted = target === "health" && retainedCreationFailures.get(result);
  const sample =
    target === "health" && result.issues.find((issue) => retainedCreationIssues.has(issue));
  const issues = sample
    ? result.issues.filter((issue) => issue === sample || !retainedCreationIssues.has(issue))
    : result.issues;
  const shown = issues.map((issue) => `${issue.id ?? issue.stage}: ${issue.reason}`).join("; ");
  const omitted = result.issueCount - issues.length;
  const paths = result.retiredCheckoutPaths;
  const preserved =
    target === "health" && paths.length > 1
      ? [`preserved ${paths.length} checkout paths, first: ${paths[0]}`]
      : paths.map((path) => `preserved checkout: ${path}`);
  const backlog = result.retiredCheckoutBacklog;
  const pressure = result.removalPressure;
  return (
    [
      `Managed worktree cleanup ${outcome}: removed ${result.removed.length}`,
      `deleted ${result.orphansDeleted} orphans`,
      `retired ${result.orphansRetired} orphan records`,
      backlog &&
        `${backlog.directoriesComplete ? "" : "at least "}${backlog.directories} retired checkout directories and ${backlog.bytesComplete ? "" : "at least "}${backlog.bytes} apparent bytes at sweep start`,
      ...preserved,
      `pruned ${result.snapshotsPruned} snapshots`,
      result.scratch &&
        `scratch (24 h) and saved output (30 days): removed ${result.scratch.entriesRemoved} entries / ${result.scratch.bytesRemoved} bytes, skipped-live ${result.scratch.skippedLive}, deferred ${result.scratch.deferred}`,
      ...(result.scratch?.errors ?? []).map((error) => `scratch cleanup deferred: ${error}`),
      result.scratchDeferred === "io-pressure" &&
        "saved output cleanup deferred: host IO pressure or Btrfs metadata reservations",
      result.gitMaintenance &&
        `Git ${result.gitMaintenance.stage}: ${result.gitMaintenance.repoRoot}`,
      result.gitMaintenance?.packsBefore !== undefined &&
        `packs ${result.gitMaintenance.packsBefore} → ${result.gitMaintenance.packsAfter ?? "pending"}`,
      result.packsRemoved !== undefined && `removed ${result.packsRemoved} packs`,
      result.eligibleCount !== undefined && `eligible ${result.eligibleCount}`,
      result.deferredCount !== undefined && `deferred ${result.deferredCount}`,
      result.failedCount !== undefined && `failed ${result.failedCount}`,
      ...Object.entries(result.failuresByStage ?? {}).map(
        ([stage, count]) => `${stage} (${count} failed)`,
      ),
      interrupted && `interrupted creations awaiting manual recovery: ${interrupted}`,
      `protected ${result.protectedCount}`,
      ...Object.entries(result.protectionReasons).map(([reason, count]) => `${reason}: ${count}`),
      result.idleSkips &&
        `not yet idle ${result.idleSkips.notIdle}; not idle-collected by owner kind ${result.idleSkips.ownerKind}`,
      pressure &&
        pressure.waits > 0 &&
        `removal waited ${Math.round(pressure.waitedMs / 1000)} s across ${pressure.waits} host IO pressure backoffs${pressure.waitingSince === null ? "" : ", waiting now"}`,
      `limits ${limits}`,
      ...Object.entries(result.evictions ?? {}).map(([reason, count]) => `${reason}: ${count}`),
      shown && `${shown}${omitted > 0 ? `; plus ${omitted} more` : ""}`,
    ]
      .filter(Boolean)
      .join("; ") + "."
  );
}

export const retainedCreationIssues = new WeakSet<ManagedWorktreeGcResult["issues"][number]>();

// The Gateway monitors the original result. Keep these uncapped counts off the wire.
export const retainedCreationFailures = new WeakMap<ManagedWorktreeGcResult, number>();
export const gitMaintenanceDeferrals = new WeakMap<ManagedWorktreeGcResult, number>();

const STALL_PASSES = 2;
const LIVE_PROTECTIONS = ["owner is active", "run lease is active", "live-refused"];
const LIVE_ISSUE = /owner is active|run lease is active|has an active run/;
const BACKLOG_GROWTH_MS = 60 * 60_000;

export function createWorktreeGcStallMonitor(onBacklogGrowth?: (message: string) => void) {
  let stalledPasses = 0;
  let backlog: { directories: number; at: number; growingSince?: number } | undefined;
  let growing = false;
  return (result: ManagedWorktreeGcResult, now: number): string | undefined => {
    const live = LIVE_PROTECTIONS.reduce(
      (total, reason) => total + (result.protectionReasons[reason] ?? 0),
      0,
    );
    const skipped = gitMaintenanceDeferrals.get(result) ?? 0;
    const noProgress =
      result.removed.length + result.orphansDeleted + result.snapshotsPruned === 0 &&
      result.failedCount + result.deferredCount - live - skipped > 0;
    stalledPasses = noProgress ? stalledPasses + 1 : 0;
    const observed = result.retiredCheckoutBacklog;
    const directories = observed?.directoriesComplete ? observed.directories : undefined;
    backlog =
      directories === undefined
        ? undefined
        : backlog && directories > backlog.directories
          ? { directories, at: now, growingSince: backlog.growingSince ?? backlog.at }
          : { directories, at: now };
    const growingMs = backlog?.growingSince === undefined ? 0 : now - backlog.growingSince;
    const wasGrowing = growing;
    growing = growingMs >= BACKLOG_GROWTH_MS;
    if (growing && !wasGrowing) {
      onBacklogGrowth?.(
        `Managed worktree retired backlog grew for ${Math.round(growingMs / 60_000)} min to ${directories} directories at sweep start. Check Gateway logs for "Retired checkout deletion batch" to see deletion counts and any skip reasons.`,
      );
    }
    if (stalledPasses !== STALL_PASSES) {
      return undefined;
    }
    const actionable = result.issues.filter(
      (issue) =>
        issue.outcome !== "retired" &&
        issue.stage !== "git-maintenance" &&
        (retainedCreationIssues.has(issue) || !LIVE_ISSUE.test(issue.reason)),
    );
    const counts = new Map<string, { count: number; sample?: string }>();
    for (const issue of actionable) {
      const reason = retainedCreationIssues.has(issue)
        ? "Interrupted worktree creation awaiting manual recovery"
        : issue.reason.split("\n")[0]!.slice(0, 160) || issue.stage;
      const entry = counts.get(reason) ?? { count: 0, sample: issue.id };
      entry.count += 1;
      counts.set(reason, entry);
    }
    const [reason, top] = [...counts].toSorted((a, b) => b[1].count - a[1].count)[0] ?? [];
    return [
      `Managed worktree reclamation stalled for ${stalledPasses} passes: removed 0, eligible ${result.eligibleCount}, failed ${result.failedCount}, deferred ${result.deferredCount}`,
      reason && `top reason (${top?.count}): ${reason}`,
      top &&
        result.issueCount > result.issues.length &&
        `based on ${result.issues.length} of ${result.issueCount} issues`,
      top?.sample && `sample: ${top.sample}`,
      "run openclaw worktrees gc and inspect the listed issues",
    ]
      .filter(Boolean)
      .join("; ");
  };
}

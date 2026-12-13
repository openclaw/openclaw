// Host classification of the run that may call the explicit `goal_wait` tool.
//
// A wait is only ever usable by a run that can take its wake: a top-level
// conversation turn on the session that owns the goal. Everything the host can
// affirmatively rule out - a scheduler admission, a scheduled-origin successor,
// a cron envelope and every spawned subagent run - must be refused before the
// tool writes a wait, arms a timer or spends wait budget. The refusal is shaped
// by the invocation, not by the session key alone: an in-session automation runs
// under its conversation's own key, so key shape cannot decide eligibility.
//
// The classification is deliberately fail-closed. A caller that cannot supply
// trustworthy invocation facts is `unclassified` and is refused, exactly like a
// caller the host classified as ineligible.

export type GoalWaitInvocation =
  | "conversation"
  | "scheduler"
  | "scheduled-origin"
  | "cron"
  | "subagent"
  | "unclassified";

/** The facts the host classification reads; every one of them is host-authored. */
export type GoalWaitInvocationFacts = {
  /** Scheduler-authored ingress authority of the admitted run. */
  admissionSource?: "operator-schedule" | "requester-schedule" | undefined;
  /** Embedded run trigger; a cron envelope reports `cron`. */
  trigger?: string | undefined;
  /** Set only for a run a spawn created. */
  spawnedBy?: string | null | undefined;
  /** Operator start grant; `operator.cron` is a cron-owned run. */
  operatorOriginStartGrant?: "operator.cron" | undefined;
  /** Run-registry fact: this run succeeded a scheduled occurrence. */
  sessionEventScheduledOrigin?: boolean | undefined;
};

/**
 * Classifies one run for `goal_wait`. Only an affirmatively identified
 * conversation turn is eligible; a missing or unreadable fact never widens
 * eligibility, it narrows it.
 */
export function classifyGoalWaitInvocation(facts: GoalWaitInvocationFacts): GoalWaitInvocation {
  if (facts.admissionSource) {
    return "scheduler";
  }
  if (facts.trigger === "cron" || facts.operatorOriginStartGrant === "operator.cron") {
    return "cron";
  }
  if (facts.spawnedBy) {
    return "subagent";
  }
  if (facts.sessionEventScheduledOrigin === true) {
    return "scheduled-origin";
  }
  // Fail closed: only a run the host affirmatively identified as an interactive
  // conversation turn is eligible. A user turn ("user") and an unscheduled session
  // event ("event", which is the goal wake turn itself) qualify; every other or
  // absent trigger - an empty fact set, a compaction/overflow continuation, a
  // memory flush, a manual run - is `unclassified` and refused exactly like an
  // explicitly ineligible run. A missing fact never widens eligibility.
  if (facts.trigger === "user" || facts.trigger === "event") {
    return "conversation";
  }
  return "unclassified";
}

/** True only for the one eligible classification. */
export function isGoalWaitInvocationEligible(invocation: GoalWaitInvocation | undefined): boolean {
  return invocation === "conversation";
}
